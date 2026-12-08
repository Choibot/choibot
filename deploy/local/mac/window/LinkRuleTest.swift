// LinkRuleTest.swift: the test of LinkRule.swift. build.sh compiles the two files into one small
// program and runs it before it builds the app:
//   swiftc -parse-as-library -swift-version 5 LinkRule.swift LinkRuleTest.swift -o <test>
// It prints "link rule: N cases ok" and ends with 0, or prints each failed case and ends with 1.

import Foundation

@main
struct LinkRuleTest {
  static func main() {
    var cases = 0
    var failed = 0

    func fail(_ text: String) {
      failed += 1
      print("FAIL " + text)
    }

    // The home of the cases: the console's address on this Mac.
    let home = URL(string: "http://localhost:3100/")!

    func decide(_ text: String, main: Bool, _ want: LinkDecision) {
      cases += 1
      guard let url = URL(string: text) else {
        fail("\(text): not an address")
        return
      }
      let got = linkDecision(url, home: home, mainFrame: main)
      if got != want {
        fail("\(text) (main frame: \(main)): \(got), not \(want)")
      }
    }

    func homeIs(_ line: String, _ want: String?) {
      cases += 1
      let got = homeOf(pageLine: line)?.absoluteString
      if got != want {
        fail("homeOf(\(line)): \(got ?? "nil"), not \(want ?? "nil")")
      }
    }

    func nameIs(_ suggested: String, taken: [String], _ want: String) {
      cases += 1
      let got = uniqueName(suggested) { taken.contains($0) }
      if got != want {
        fail("uniqueName(\(suggested)) with \(taken): \(got), not \(want)")
      }
    }

    // The link rule.
    decide("http://localhost:3100/x", main: true, LinkDecision.load)
    decide("http://localhost:3100/x", main: false, LinkDecision.load)
    decide("http://localhost:3101/", main: true, LinkDecision.browser)
    decide("http://127.0.0.1:3100/", main: true, LinkDecision.browser)
    decide("https://localhost:3100/", main: true, LinkDecision.browser)
    decide("https://github.com/login/device", main: true, LinkDecision.browser)
    decide("https://github.com/login/device", main: false, LinkDecision.none)
    decide("about:blank", main: false, LinkDecision.load)
    decide("about:blank", main: true, LinkDecision.none)
    decide("data:text/html,x", main: true, LinkDecision.none)
    decide("data:text/html,x", main: false, LinkDecision.load)
    decide("blob:http://localhost:3100/u", main: true, LinkDecision.load)
    decide("blob:http://localhost:3100/u", main: false, LinkDecision.load)
    decide("blob:https://x.example/u", main: true, LinkDecision.none)
    decide("blob:https://x.example/u", main: false, LinkDecision.none)
    decide("file:///etc/hosts", main: true, LinkDecision.none)
    decide("file:///etc/hosts", main: false, LinkDecision.none)
    decide("mailto:a", main: true, LinkDecision.none)

    // The page line of `choibot start --app`.
    homeIs("page http://localhost:3100/first-run#k=abc", "http://localhost:3100")
    homeIs("page http://localhost:3100/", "http://localhost:3100")
    homeIs("page https://localhost:3100/", nil)
    homeIs("page http://example.com:3100/", nil)
    homeIs("page http://localhost/", nil)
    homeIs("page http://localhost:0/", nil)
    homeIs("pages http://localhost:3100/", nil)
    homeIs("", nil)
    cases += 1
    if pageOf(pageLine: "page http://localhost:3100/first-run#k=abc")?.absoluteString != "http://localhost:3100/first-run#k=abc" {
      fail("pageOf: not the address of the line")
    }

    // The names of downloads.
    nameIs("a.txt", taken: [], "a.txt")
    nameIs("a.txt", taken: ["a.txt"], "a (1).txt")
    nameIs("a.txt", taken: ["a.txt", "a (1).txt"], "a (2).txt")
    nameIs("../x/y.pdf", taken: [], "y.pdf")
    nameIs("", taken: [], "download")
    nameIs("noext", taken: ["noext"], "noext (1)")
    nameIs("x:y.txt", taken: [], "x_y.txt")
    nameIs("..", taken: [], "download")

    if failed > 0 {
      print("link rule: \(failed) of \(cases) cases failed")
      exit(1)
    }
    print("link rule: \(cases) cases ok")
  }
}
