// ChoiBot.swift: the Mac app of ChoiBot, the console in its own window (AppKit + WKWebView).
// build.sh builds it with LinkRule.swift, for arm64 and x86_64 (macOS 14 or newer):
//   swiftc -parse-as-library -swift-version 5 -O -target <arch>-apple-macos14 ChoiBot.swift LinkRule.swift
// make-launcher.sh puts it in ~/Applications/ChoiBot.app as the app's program.
//
// - `ChoiBot --check` prints "ChoiBot window 2" and ends with 0, with no window.
// - At launch, the app runs `~/.choibot/bin/choibot start --app` (stdin /dev/null, stdout and
//   stderr to ~/.choibot/launcher.log). The last line "page http://localhost:<port>/..." of that
//   start is the page that the window shows. Meanwhile and after a stop, a line of text shows.
// - The console's own address stays in the app; another http(s) address opens in the browser;
//   other schemes open nowhere (LinkRule.swift).
// - The page has no bridge to the app (no script message handler) and no Web Inspector.

import AppKit
import WebKit
import Darwin

// The lines that the window shows in place of the console.
let waitText = "ChoiBot starts. This takes about a minute."
let noStartText = "ChoiBot did not start. Its log: ~/.choibot/launcher.log"
let noInstallText = "ChoiBot is not installed on this Mac. Paste the install line in Terminal."
let noAnswerText = "The page of ChoiBot does not answer."
let againText = "Cmd+R tries again."

// The loads again after an end of the page's process: at most this many in this many seconds.
let crashReloadLimit = 3
let crashReloadSeconds: TimeInterval = 60

// A path in ~/.choibot.
func choibotPath(_ name: String) -> String {
  return NSHomeDirectory() + "/.choibot/" + name
}

// Starts `<tool> start --app` in a new session of its own: a quit of the app does not stop it.
// stdin is /dev/null; stdout and stderr go to log (written from its start). No other open file of
// the app goes to it. The process id, or nil when it does not start.
func spawnStart(tool: String, log: String) -> pid_t? {
  var actions: posix_spawn_file_actions_t? = nil
  var attr: posix_spawnattr_t? = nil
  guard posix_spawn_file_actions_init(&actions) == 0 else { return nil }
  defer { posix_spawn_file_actions_destroy(&actions) }
  guard posix_spawnattr_init(&attr) == 0 else { return nil }
  defer { posix_spawnattr_destroy(&attr) }
  guard posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0) == 0,
        posix_spawn_file_actions_addopen(&actions, 1, log, O_WRONLY | O_CREAT | O_TRUNC, 0o644) == 0,
        posix_spawn_file_actions_adddup2(&actions, 1, 2) == 0 else { return nil }
  guard posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT)) == 0 else { return nil }

  // The C strings of the arguments and of the environment: made here, freed at the end.
  let argv: [UnsafeMutablePointer<CChar>?] = [strdup(tool), strdup("start"), strdup("--app"), nil]
  defer { for p in argv { free(p) } }
  var envp: [UnsafeMutablePointer<CChar>?] = []
  for (key, value) in ProcessInfo.processInfo.environment {
    envp.append(strdup(key + "=" + value))
  }
  envp.append(nil)
  defer { for p in envp { free(p) } }

  var pid: pid_t = 0
  guard posix_spawn(&pid, tool, &actions, &attr, argv, envp) == 0 else { return nil }
  return pid
}

// Waits for the end of the process pid: its exit code, or -1 when it did not exit by itself.
// (WIFEXITED and WEXITSTATUS are C macros, which Swift does not see.)
func waitExit(_ pid: pid_t) -> Int32 {
  var status: Int32 = 0
  while true {
    let r = waitpid(pid, &status, 0)
    if r == pid { break }
    if r == -1 && errno == EINTR { continue }
    return -1
  }
  if (status & 0x7f) == 0 {
    return (status >> 8) & 0xff
  }
  return -1
}

@main
@MainActor
struct ChoiBotMain {
  static func main() {
    // The program check of make-launcher.sh and build.sh: before any window.
    if CommandLine.arguments.dropFirst().contains("--check") {
      print("ChoiBot window 2")
      exit(0)
    }
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    // app.delegate does not keep the delegate: it lives here until the app ends.
    withExtendedLifetime(delegate) {
      app.run()
    }
  }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
  private var window: NSWindow!
  private var web: WKWebView!
  private var label: NSTextField!
  // The console's home (http://localhost:<port>), from the page line of the last good start.
  private var home: URL?
  // True when the web view shows the console; false when the line of text shows.
  private var showsConsole = false
  // True while a start runs: one start at a time.
  private var starting = false
  // The second windows (window.open of the console's own address), and their title watches.
  private var extraWindows: [NSWindow] = []
  private var titleWatches: [ObjectIdentifier: NSKeyValueObservation] = [:]
  // The files of the downloads that run, so that two downloads never get the same name.
  private var downloadPaths: [ObjectIdentifier: String] = [:]
  // Per web view: the times of its loads again after an end of the page's process.
  private var crashReloads: [ObjectIdentifier: [Date]] = [:]

  // ---- the app ----

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSWindow.allowsAutomaticWindowTabbing = false
    buildMenus()
    buildWindow()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate()
    start()
  }

  // The last window closed: the app stays (a Dock click opens the window again).
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return false
  }

  func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
    return true
  }

  // A Dock click, or `open` of the app while it runs: the window again. A new start when no
  // console shows, or when a claim waits and the window is not on its page.
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if window.isMiniaturized {
      window.deminiaturize(nil)
    }
    window.makeKeyAndOrderFront(nil)
    let claimWaits = FileManager.default.fileExists(atPath: choibotPath("claim"))
    let path = web.url?.path ?? ""
    if !showsConsole || (claimWaits && path != "/first-run") {
      start()
    }
    return false
  }

  // ---- the menus ----

  private func menuItem(_ title: String, _ action: Selector, _ key: String,
                        _ mods: NSEvent.ModifierFlags = [.command], to target: AnyObject? = nil) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
    item.keyEquivalentModifierMask = mods
    item.target = target
    return item
  }

  private func addMenu(_ menu: NSMenu, to bar: NSMenu) {
    let holder = NSMenuItem(title: menu.title, action: nil, keyEquivalent: "")
    holder.submenu = menu
    bar.addItem(holder)
  }

  private func buildMenus() {
    let bar = NSMenu()

    let appMenu = NSMenu(title: "ChoiBot")
    appMenu.addItem(menuItem("About ChoiBot", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""))
    appMenu.addItem(NSMenuItem.separator())
    appMenu.addItem(menuItem("Hide ChoiBot", #selector(NSApplication.hide(_:)), "h"))
    appMenu.addItem(menuItem("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]))
    appMenu.addItem(menuItem("Show All", #selector(NSApplication.unhideAllApplications(_:)), ""))
    appMenu.addItem(NSMenuItem.separator())
    appMenu.addItem(menuItem("Quit ChoiBot", #selector(NSApplication.terminate(_:)), "q"))
    addMenu(appMenu, to: bar)

    // The standard actions of the text in the page: the first responder takes them.
    let editMenu = NSMenu(title: "Edit")
    editMenu.addItem(menuItem("Undo", Selector(("undo:")), "z"))
    editMenu.addItem(menuItem("Redo", Selector(("redo:")), "z", [.command, .shift]))
    editMenu.addItem(NSMenuItem.separator())
    editMenu.addItem(menuItem("Cut", Selector(("cut:")), "x"))
    editMenu.addItem(menuItem("Copy", Selector(("copy:")), "c"))
    editMenu.addItem(menuItem("Paste", Selector(("paste:")), "v"))
    editMenu.addItem(menuItem("Select All", Selector(("selectAll:")), "a"))
    addMenu(editMenu, to: bar)

    let viewMenu = NSMenu(title: "View")
    viewMenu.addItem(menuItem("Reload", #selector(AppDelegate.reloadPage(_:)), "r", to: self))
    viewMenu.addItem(NSMenuItem.separator())
    viewMenu.addItem(menuItem("Actual Size", #selector(AppDelegate.actualSizePage(_:)), "0", to: self))
    viewMenu.addItem(menuItem("Zoom In", #selector(AppDelegate.zoomInPage(_:)), "=", to: self))
    // Cmd+"+" too (Shift and "=" on most keyboards), with no second line in the menu.
    let zoomPlus = menuItem("Zoom In", #selector(AppDelegate.zoomInPage(_:)), "+", to: self)
    zoomPlus.isHidden = true
    zoomPlus.allowsKeyEquivalentWhenHidden = true
    viewMenu.addItem(zoomPlus)
    viewMenu.addItem(menuItem("Zoom Out", #selector(AppDelegate.zoomOutPage(_:)), "-", to: self))
    viewMenu.addItem(NSMenuItem.separator())
    viewMenu.addItem(menuItem("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.control, .command]))
    addMenu(viewMenu, to: bar)

    let windowMenu = NSMenu(title: "Window")
    windowMenu.addItem(menuItem("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"))
    windowMenu.addItem(menuItem("Close", #selector(NSWindow.performClose(_:)), "w"))
    addMenu(windowMenu, to: bar)

    NSApp.mainMenu = bar
    NSApp.windowsMenu = windowMenu
  }

  // ---- the main window ----

  private func buildWindow() {
    let frame = NSRect(x: 0, y: 0, width: 1200, height: 800)
    window = NSWindow(contentRect: frame,
                      styleMask: [.titled, .closable, .miniaturizable, .resizable],
                      backing: .buffered, defer: false)
    window.title = "ChoiBot"
    window.isReleasedWhenClosed = false
    window.delegate = self
    window.minSize = NSSize(width: 480, height: 360)
    window.collectionBehavior.insert(.fullScreenPrimary)
    // Size and place of the last run, else the middle of the screen.
    if !window.setFrameUsingName("ChoiBot") {
      window.center()
    }
    window.setFrameAutosaveName("ChoiBot")

    let config = WKWebViewConfiguration()
    // The default store keeps the sign-in of the console (its localStorage) from run to run.
    config.websiteDataStore = WKWebsiteDataStore.default()
    config.applicationNameForUserAgent = "ChoiBot/2"

    let box = NSView(frame: frame)
    web = WKWebView(frame: box.bounds, configuration: config)
    web.autoresizingMask = [.width, .height]
    web.navigationDelegate = self
    web.uiDelegate = self
    web.isInspectable = false
    web.isHidden = true
    box.addSubview(web)

    label = NSTextField(wrappingLabelWithString: "")
    label.alignment = .center
    label.font = NSFont.systemFont(ofSize: 15)
    label.textColor = NSColor.secondaryLabelColor
    label.preferredMaxLayoutWidth = 560
    label.translatesAutoresizingMaskIntoConstraints = false
    box.addSubview(label)
    NSLayoutConstraint.activate([
      label.centerXAnchor.constraint(equalTo: box.centerXAnchor),
      label.centerYAnchor.constraint(equalTo: box.centerYAnchor),
      label.widthAnchor.constraint(lessThanOrEqualToConstant: 560),
      label.leadingAnchor.constraint(greaterThanOrEqualTo: box.leadingAnchor, constant: 24),
      label.trailingAnchor.constraint(lessThanOrEqualTo: box.trailingAnchor, constant: -24),
    ])

    window.contentView = box
    watchTitle(web)
  }

  // The line of text in place of the console.
  private func showMessage(_ text: String) {
    label.stringValue = text
    label.isHidden = false
    web.isHidden = true
    showsConsole = false
    window.title = "ChoiBot"
  }

  private func showConsole() {
    label.isHidden = true
    web.isHidden = false
    showsConsole = true
    // The keys go to the page at once (a field with autofocus gets them with no click first).
    window.makeFirstResponder(web)
    titleChanged(web)
  }

  // The title of a window: the title of its page, or "ChoiBot".
  private func watchTitle(_ view: WKWebView) {
    let watch = view.observe(\.title, options: [.new]) { seen, _ in
      Task { @MainActor in
        self.titleChanged(seen)
      }
    }
    titleWatches[ObjectIdentifier(view)] = watch
  }

  private func titleChanged(_ view: WKWebView) {
    if view === web && !showsConsole {
      return
    }
    let text = (view.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    view.window?.title = text.isEmpty ? "ChoiBot" : text
  }

  // ---- the start ----

  // Runs `choibot start --app`, then shows its page (startEnded).
  private func start() {
    if starting {
      return
    }
    // A new start: the count of the loads again of the main window starts again.
    if let main = web {
      crashReloads.removeValue(forKey: ObjectIdentifier(main))
    }
    let tool = choibotPath("bin/choibot")
    guard FileManager.default.isExecutableFile(atPath: tool) else {
      showMessage(noInstallText)
      return
    }
    if !showsConsole {
      showMessage(waitText)
    }
    guard let pid = spawnStart(tool: tool, log: choibotPath("launcher.log")) else {
      showMessage(noStartText + "\n" + againText)
      return
    }
    starting = true
    // The wait runs on a background thread; the end comes back to the main thread.
    DispatchQueue.global(qos: .userInitiated).async {
      let code = waitExit(pid)
      Task { @MainActor in
        self.startEnded(code)
      }
    }
  }

  private func startEnded(_ code: Int32) {
    starting = false
    var lines: [String] = []
    if let data = FileManager.default.contents(atPath: choibotPath("launcher.log")) {
      lines = String(decoding: data, as: UTF8.self)
        .components(separatedBy: "\n")
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
    }
    if code == 0,
       let line = lines.last(where: { $0.hasPrefix("page ") }),
       let page = pageOf(pageLine: line),
       let newHome = homeOf(pageLine: line) {
      // The console shows already and no claim comes with the line: the page stays as it is.
      if showsConsole && !line.contains("#k=") && home == newHome {
        return
      }
      home = newHome
      showConsole()
      web.load(URLRequest(url: page))
      return
    }
    var stopText = noStartText
    if let stop = lines.first(where: { $0.hasPrefix("✖ ") }) {
      let text = String(stop.dropFirst(2)).trimmingCharacters(in: .whitespaces)
      if !text.isEmpty {
        stopText = text
      }
    }
    showMessage(stopText + "\n" + againText)
  }

  // ---- the View menu ----

  // The web view of the key window: a second window, else the main window.
  private func activeWebView() -> WKWebView {
    if let key = NSApp.keyWindow, key !== window, let view = key.contentView as? WKWebView {
      return view
    }
    return web
  }

  // Cmd+R: the console shows → it loads again; else a new start.
  @objc func reloadPage(_ sender: Any?) {
    let view = activeWebView()
    // Cmd+R: the count of the loads again of this web view starts again.
    crashReloads.removeValue(forKey: ObjectIdentifier(view))
    if view !== web {
      view.reload()
    } else if showsConsole {
      web.reload()
    } else {
      start()
    }
  }

  @objc func actualSizePage(_ sender: Any?) {
    activeWebView().pageZoom = 1
  }

  @objc func zoomInPage(_ sender: Any?) {
    let view = activeWebView()
    view.pageZoom = min(3, view.pageZoom * 1.1)
  }

  @objc func zoomOutPage(_ sender: Any?) {
    let view = activeWebView()
    view.pageZoom = max(0.5, view.pageZoom / 1.1)
  }

  // ---- the second windows ----

  private func openSecondWindow(_ configuration: WKWebViewConfiguration) -> WKWebView {
    let frame = NSRect(x: 0, y: 0, width: 1000, height: 720)
    let view = WKWebView(frame: frame, configuration: configuration)
    view.navigationDelegate = self
    view.uiDelegate = self
    view.isInspectable = false
    let other = NSWindow(contentRect: frame,
                         styleMask: [.titled, .closable, .miniaturizable, .resizable],
                         backing: .buffered, defer: false)
    other.title = "ChoiBot"
    other.isReleasedWhenClosed = false
    other.delegate = self
    other.contentView = view
    other.initialFirstResponder = view
    other.setFrameTopLeftPoint(NSPoint(x: window.frame.minX + 40, y: window.frame.maxY - 40))
    extraWindows.append(other)
    watchTitle(view)
    other.makeKeyAndOrderFront(nil)
    return view
  }

  func windowWillClose(_ notification: Notification) {
    guard let closing = notification.object as? NSWindow, closing !== window else { return }
    if let view = closing.contentView as? WKWebView {
      titleWatches.removeValue(forKey: ObjectIdentifier(view))
      crashReloads.removeValue(forKey: ObjectIdentifier(view))
    }
    extraWindows.removeAll(where: { $0 === closing })
  }

  // window.open of the console's own address: a second window. Another http(s) address: the
  // browser. Anything else (about:blank, no address): nil, and the console uses its link.
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
               for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    guard let home = home, let url = navigationAction.request.url else { return nil }
    switch linkDecision(url, home: home, mainFrame: true) {
    case .load:
      return openSecondWindow(configuration)
    case .browser:
      NSWorkspace.shared.open(url)
      return nil
    case .none:
      return nil
    }
  }

  // window.close() in a second window.
  func webViewDidClose(_ webView: WKWebView) {
    for other in extraWindows where other.contentView === webView {
      other.close()
    }
  }

  // ---- the link rule ----

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
               decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
    guard let home = home, let url = navigationAction.request.url else {
      decisionHandler(.cancel)
      return
    }
    // No target frame: a new window (target=_blank, window.open), as a main frame.
    let mainFrame = navigationAction.targetFrame?.isMainFrame ?? true
    switch linkDecision(url, home: home, mainFrame: mainFrame) {
    case .load:
      decisionHandler(navigationAction.shouldPerformDownload ? .download : .allow)
    case .browser:
      NSWorkspace.shared.open(url)
      decisionHandler(.cancel)
    case .none:
      decisionHandler(.cancel)
    }
  }

  // The end of a redirect: each response, of the main frame or of a frame, passes the link rule
  // again (the main frame shows only the console's own origin). A file that the page cannot show,
  // or an attachment, is a download.
  func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
               decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void) {
    guard let home = home, let url = navigationResponse.response.url,
          linkDecision(url, home: home, mainFrame: navigationResponse.isForMainFrame) == LinkDecision.load else {
      decisionHandler(.cancel)
      return
    }
    if !navigationResponse.canShowMIMEType || isAttachment(navigationResponse.response) {
      decisionHandler(.download)
      return
    }
    decisionHandler(.allow)
  }

  private func isAttachment(_ response: URLResponse) -> Bool {
    guard let http = response as? HTTPURLResponse,
          let value = http.value(forHTTPHeaderField: "Content-Disposition") else { return false }
    return value.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("attachment")
  }

  // ---- load errors ----

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    loadFailed(webView, error)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    loadFailed(webView, error)
  }

  // A load of the main window that fails: the page does not answer. Not an error: a load that a
  // newer one stops (-999), a load that the link rule stops or makes a download (102), media (204).
  private func loadFailed(_ view: WKWebView, _ error: Error) {
    guard view === web else { return }
    let e = error as NSError
    if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled {
      return
    }
    if e.domain == "WebKitErrorDomain" && (e.code == 102 || e.code == 204) {
      return
    }
    showMessage(noAnswerText + "\n" + againText)
  }

  // The process of the page ended (a crash, or macOS took its memory back): load it again, at most
  // crashReloadLimit times in crashReloadSeconds. After that, the main window shows the line of
  // text (Cmd+R tries again) and a second window stays as it is.
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    let key = ObjectIdentifier(webView)
    let now = Date()
    var times = (crashReloads[key] ?? []).filter { now.timeIntervalSince($0) < crashReloadSeconds }
    if times.count >= crashReloadLimit {
      crashReloads[key] = times
      if webView === web {
        showMessage(noAnswerText + "\n" + againText)
      }
      return
    }
    times.append(now)
    crashReloads[key] = times
    webView.reload()
  }

  // ---- alert, confirm, prompt: boxes on the window ----

  private func present(_ alert: NSAlert, on view: WKWebView, done: @escaping (NSApplication.ModalResponse) -> Void) {
    guard let host = view.window else {
      done(alert.runModal())
      return
    }
    if !host.isVisible {
      host.makeKeyAndOrderFront(nil)
    }
    alert.beginSheetModal(for: host) { response in
      done(response)
    }
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
               initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping @MainActor @Sendable () -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: "OK")
    present(alert, on: webView) { _ in
      completionHandler()
    }
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
               initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping @MainActor @Sendable (Bool) -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    present(alert, on: webView) { response in
      completionHandler(response == .alertFirstButtonReturn)
    }
  }

  func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
               defaultText: String?, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping @MainActor @Sendable (String?) -> Void) {
    let alert = NSAlert()
    alert.messageText = prompt
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    let field = NSTextField(string: defaultText ?? "")
    field.frame = NSRect(x: 0, y: 0, width: 320, height: 24)
    alert.accessoryView = field
    alert.window.initialFirstResponder = field
    present(alert, on: webView) { response in
      completionHandler(response == .alertFirstButtonReturn ? field.stringValue : nil)
    }
  }

  // ---- file choice: the open panel of macOS ----

  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
               initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.canChooseFiles = true
    panel.canChooseDirectories = parameters.allowsDirectories
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    let finish: (NSApplication.ModalResponse) -> Void = { response in
      completionHandler(response == .OK ? panel.urls : nil)
    }
    guard let host = webView.window else {
      finish(panel.runModal())
      return
    }
    panel.beginSheetModal(for: host) { response in
      finish(response)
    }
  }

  // ---- downloads: to ~/Downloads, with a new name when the name is taken ----

  func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
    download.delegate = self
  }

  func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
    download.delegate = self
  }

  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                suggestedFilename: String,
                completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
    let folder = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Downloads", isDirectory: true)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let taken = Set(downloadPaths.values)
    let name = uniqueName(suggestedFilename) { candidate in
      let path = folder.appendingPathComponent(candidate).path
      return taken.contains(path) || FileManager.default.fileExists(atPath: path)
    }
    let target = folder.appendingPathComponent(name)
    downloadPaths[ObjectIdentifier(download)] = target.path
    completionHandler(target)
  }

  func downloadDidFinish(_ download: WKDownload) {
    downloadPaths.removeValue(forKey: ObjectIdentifier(download))
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    downloadPaths.removeValue(forKey: ObjectIdentifier(download))
  }
}
