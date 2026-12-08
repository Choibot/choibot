// LinkRule.swift: the rules of the ChoiBot window that need no window (Foundation only), so that
// LinkRuleTest.swift can test them with no screen:
// - linkDecision: where an address opens (in the window, in the browser, or not at all);
// - pageOf / homeOf: the page line of `choibot start --app`;
// - uniqueName: a name in ~/Downloads that no file has yet.

import Foundation

// Where an address opens.
enum LinkDecision {
  case load     // in the window
  case browser  // in the default browser of the Mac
  case none     // nowhere
}

// The origin of an http or https address: scheme, host and port (80 or 443 when the address has
// no port). nil for any other scheme, or an address with no host.
func originOf(_ url: URL) -> String? {
  guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
  guard let host = url.host?.lowercased(), !host.isEmpty else { return nil }
  let port = url.port ?? (scheme == "https" ? 443 : 80)
  return scheme + "://" + host + ":" + String(port)
}

// The link rule. home is the console's address (http://localhost:<port>). mainFrame is false for
// an address that opens in a frame of the page.
// - The console's own origin: in the window. A blob: address of the console's origin: in the window.
// - Another http or https address: the browser for the main frame, nothing for a frame.
// - about: and data: in a frame (the console's own frames): in the window; in the main frame: nothing.
// - Any other scheme (file:, mailto:, ...): nothing.
func linkDecision(_ url: URL, home: URL, mainFrame: Bool) -> LinkDecision {
  let homeOrigin = originOf(home)
  let scheme = (url.scheme ?? "").lowercased()
  if scheme == "http" || scheme == "https" {
    if let origin = originOf(url), origin == homeOrigin {
      return LinkDecision.load
    }
    return mainFrame ? LinkDecision.browser : LinkDecision.none
  }
  if scheme == "blob" {
    // blob:http://localhost:3100/<id>: the inner address names the origin.
    let text = url.absoluteString
    guard text.count > 5, let inner = URL(string: String(text.dropFirst(5))) else { return LinkDecision.none }
    if let origin = originOf(inner), origin == homeOrigin {
      return LinkDecision.load
    }
    return LinkDecision.none
  }
  if scheme == "about" || scheme == "data" {
    return mainFrame ? LinkDecision.none : LinkDecision.load
  }
  return LinkDecision.none
}

// The address of a page line, "page http://localhost:<port>/<path>[#k=<claim>]". nil unless the
// line starts with "page ", the scheme is http, the host is localhost and the port is 1-65535.
func pageOf(pageLine: String) -> URL? {
  let line = pageLine.trimmingCharacters(in: .whitespacesAndNewlines)
  let head = "page "
  guard line.hasPrefix(head) else { return nil }
  let text = String(line.dropFirst(head.count)).trimmingCharacters(in: .whitespaces)
  guard !text.isEmpty, !text.contains(" ") else { return nil }
  guard let url = URL(string: text) else { return nil }
  guard url.scheme?.lowercased() == "http", url.host?.lowercased() == "localhost" else { return nil }
  guard let port = url.port, port >= 1, port <= 65535 else { return nil }
  guard url.user == nil, url.password == nil else { return nil }
  return url
}

// The console's home of a page line: http://localhost:<port>, with no path. nil as for pageOf.
func homeOf(pageLine: String) -> URL? {
  guard let page = pageOf(pageLine: pageLine), let port = page.port else { return nil }
  return URL(string: "http://localhost:" + String(port))
}

// A name for a download in a folder: the last part of the name the page gives, with "/" and ":"
// changed to "_" ("download" when nothing is left). When existing() says the name is taken:
// "a (1).txt", then "a (2).txt", and so on. A file is never written over.
func uniqueName(_ suggested: String, existing: (String) -> Bool) -> String {
  let parts = suggested.split(separator: "/", omittingEmptySubsequences: true)
  var name = parts.last.map { String($0) } ?? ""
  name = name.replacingOccurrences(of: "/", with: "_")
  name = name.replacingOccurrences(of: ":", with: "_")
  name = name.trimmingCharacters(in: .whitespacesAndNewlines)
  if name.isEmpty || name == "." || name == ".." {
    name = "download"
  }
  if !existing(name) {
    return name
  }
  // "a.txt" → "a" + ".txt"; "noext" and ".profile" have no extension.
  var stem = name
  var ext = ""
  if let dot = name.lastIndex(of: "."), dot != name.startIndex {
    stem = String(name[name.startIndex..<dot])
    ext = String(name[dot...])
  }
  var n = 1
  while n < 10000 {
    let candidate = stem + " (" + String(n) + ")" + ext
    if !existing(candidate) {
      return candidate
    }
    n += 1
  }
  return stem + " (" + UUID().uuidString + ")" + ext
}
