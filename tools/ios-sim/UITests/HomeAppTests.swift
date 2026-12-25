import XCTest

/// Safari で開いたアプリを「ホーム画面に追加」し、ホーム画面から開いてスクロールし、写真を撮る。
final class HomeAppTests: XCTestCase {
    let env = ProcessInfo.processInfo.environment
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let webapp = XCUIApplication(bundleIdentifier: "com.apple.webapp")
    var dir: String { env["SHOT_DIR"] ?? NSTemporaryDirectory() }

    override func setUp() { continueAfterFailure = false }

    func shot(_ name: String) {
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
    }
    func dump(_ app: XCUIApplication, _ name: String) {
        try? app.debugDescription.write(toFile: "\(dir)/\(name).txt", atomically: true, encoding: .utf8)
    }
    /// 種類（ボタン・セルなど）を問わず、名前か identifier で探す
    func find(_ app: XCUIApplication, _ names: [String], wait: TimeInterval = 8) -> XCUIElement? {
        let p = NSPredicate(format: "label IN %@ OR identifier IN %@", names, names)
        let q = app.descendants(matching: .any).matching(p)
        guard q.firstMatch.waitForExistence(timeout: wait) else { return nil }
        return q.allElementsBoundByIndex.first { $0.isHittable } ?? q.firstMatch
    }
    func must(_ app: XCUIApplication, _ names: [String], _ step: String) -> XCUIElement {
        if let e = find(app, names) { return e }
        shot("NG_\(step)"); dump(app, "NG_\(step)"); dump(springboard, "NG_\(step)_springboard")
        XCTFail("\(step)：\(names) が見つからない")
        return app
    }

    func testHomeScreenApp() {
        safari.activate()
        sleep(3)
        shot("01_safari")
        must(safari, ["ShareButton", "Share"], "共有").tap()
        sleep(2)
        shot("02_share"); dump(safari, "02_share")
        if find(safari, ["Add to Home Screen"], wait: 3) == nil {
            if let more = find(safari, ["View More", "More"], wait: 2) { more.tap(); sleep(1) } else { safari.swipeUp() }
            shot("02b_share")
        }
        must(safari, ["Add to Home Screen"], "ホーム画面に追加").tap()
        sleep(2)
        shot("03_add")
        must(safari, ["Add"], "追加").tap()
        sleep(3)
        XCUIDevice.shared.press(.home)
        sleep(2)
        shot("04_home")
        must(springboard, ["論証集"], "アイコン").tap()
        sleep(5)
        shot("05_top")
        dump(webapp, "05_webapp")
        dump(springboard, "05_springboard")
        let s = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8))
        let e = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
        s.press(forDuration: 0.05, thenDragTo: e)
        sleep(2)
        shot("06_scrolled")
    }
}
