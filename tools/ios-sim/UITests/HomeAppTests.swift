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

    /// Safari で開いて「ホーム画面に追加」する
    func test1_add() {
        safari.activate()
        // 起動したばかりのシミュレータは重く、読み込みが時間切れになることがあるので、出るまで読み直す
        let title = safari.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "論証集アプリ")).firstMatch
        for n in 1...6 where !title.waitForExistence(timeout: 20) {
            print("MEASURE 読み直し \(n)")
            if let r = find(safari, ["ReloadButton", "StopButton"], wait: 2) { r.tap() }
        }
        shot("01_safari")
        if !title.exists { dump(safari, "NG_読み込み"); XCTFail("アプリのページが読み込めない") }
        // 起動したばかりだと、押しても共有の画面が開かないことがあるので、開くまで押し直す
        for n in 1...4 {
            must(safari, ["ShareButton", "Share"], "共有").tap()
            if find(safari, ["View More", "Add to Home Screen"], wait: 15) != nil { break }
            print("MEASURE 共有を押し直し \(n)")
        }
        sleep(1)
        shot("02_share"); dump(safari, "02_share")
        for n in 1...3 where find(safari, ["Add to Home Screen"], wait: 2) == nil {
            if let more = find(safari, ["View More"], wait: 1) { more.tap() } else { safari.swipeUp() }
            sleep(1)
            shot("02_share_\(n)")
        }
        must(safari, ["Add to Home Screen"], "ホーム画面に追加").tap()
        // 題名とアイコンを読み終わるまで「Add」は押せない（薄い色）
        let add = safari.buttons["Add"].firstMatch
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == true AND enabled == true"), object: add)
        let waited = XCTWaiter().wait(for: [ready], timeout: 90)
        shot("03_add"); dump(safari, "03_add")
        XCTAssertEqual(waited, .completed, "「Add」が押せるようにならない")
        add.tap()
        XCTAssertTrue(add.waitForNonExistence(timeout: 20), "追加の画面が閉じない")
        sleep(3)
        XCUIDevice.shared.press(.home)
        sleep(2)
        shot("04_home"); dump(springboard, "04_home")
        XCTAssertTrue(springboard.icons["論証集"].waitForExistence(timeout: 10), "ホーム画面に「論証集」が無い")
    }

    /// ページ自身が 0.5 秒ごとに知らせてくる、今の様子（tools/ios-sim/site.js が page.json に書く）
    struct Page: Decodable {
        let scroll: Double, page: String, offset: Double, row1: [Double], row2: [Double], other: [Double]
        /// 画面の上での位置（ページは時計の帯の下から始まるので、その分を足す）
        func frame(_ r: [Double]) -> CGRect { CGRect(x: r[0], y: r[1] + offset, width: r[2], height: r[3]) }
    }
    /// 条件に合う知らせが来るまで待つ。古い知らせ（2秒より前）は使わない
    func page(wait: TimeInterval, _ ok: (Page) -> Bool = { _ in true }) -> Page? {
        let file = URL(fileURLWithPath: "\(dir)/page.json"), end = Date().addingTimeInterval(wait)
        repeat {
            if let at = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.modificationDate] as? Date, at.timeIntervalSinceNow > -2,
               let data = try? Data(contentsOf: file), let p = try? JSONDecoder().decode(Page.self, from: data), ok(p) { return p }
            usleep(300_000)
        } while Date() < end
        return nil
    }
    func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
        springboard.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y))
    }

    /// ホーム画面から開き、長いページ（⚙️ その他）を下にスクロールして撮る。SHOT_NAME は写真の名前の頭
    func test2_scroll() {
        let name = env["SHOT_NAME"] ?? "now"
        // 起動したばかりだと、開く・押す・なぞるのどれも効かないことがあるので、効いたのを確かめて進む
        var now: Page?
        for n in 1...3 {
            openFromHome(name)
            now = page(wait: 60)
            if now != nil { break }
            print("MEASURE 開き直し \(n)"); shot("NG_\(name)_開かない\(n)")
            webapp.terminate(); sleep(2)
        }
        shot("\(name)_1_開いた所")
        XCTAssertNotNil(now, "ホーム画面から開いても、ページの知らせが来ない")
        for n in 1...5 {
            guard let p = page(wait: 10) else { continue }
            if p.page == "settingsPage" { break }
            if n > 1 { print("MEASURE タブを押し直し \(n)") }
            let f = p.frame(p.other)
            point(f.midX, f.midY).tap()
            _ = page(wait: 8) { $0.page == "settingsPage" }
        }
        shot("\(name)_2_その他")
        XCTAssertNotNil(page(wait: 5) { $0.page == "settingsPage" }, "「その他」に切り替わらない")
        // タブの帯が上に貼り付くまでなぞる（貼り付かないまま測ると、必ず合格になってしまう）
        for n in 1...5 where page(wait: 5, { $0.scroll > 300 }) == nil {
            if n > 1 { print("MEASURE なぞり直し \(n)") }
            let h = springboard.frame.height, x = springboard.frame.width * 0.97
            point(x, h * 0.8).press(forDuration: 0.05, thenDragTo: point(x, h * 0.35))
        }
        sleep(3) // 勢いが止まり、スクロールバーが消えるまで
        shot("\(name)_3_スクロール")
        guard let p = page(wait: 5, { $0.scroll > 300 }) else { return XCTFail("スクロールしていない") }
        let row1 = p.frame(p.row1), row2 = p.frame(p.row2)
        XCTAssertLessThan(row1.minY, 120, "タブの帯が上に貼り付いていない")
        // 1段目の字が、2段目と同じくらいくっきりしているか（iPad が時計の帯の下にかけるぼかしに隠れていないか）
        let up = sharpness(row1), down = sharpness(row2)
        XCTAssertGreaterThan(down, 80, "2段目の字が測れていない（場所がずれているか、何かに隠れている）")
        let ratio = Double(up) / Double(max(down, 1))
        print("MEASURE \(name)：1段目の上端 \(Int(row1.minY.rounded()))px・くっきり度 \(up)／2段目 \(down)＝\(String(format: "%.2f", ratio))")
        if env["SHOT_CHECK"] == "1" { XCTAssertGreaterThan(ratio, 0.7, "タブの1段目がぼけている") }
    }

    /// ホーム画面の「論証集」を押す
    func openFromHome(_ name: String) {
        XCUIDevice.shared.press(.home)
        sleep(2)
        // 1度開くと Dock の「最近使ったアプリ」にも出て2つになるので、押せる方を選ぶ
        let icons = springboard.icons.matching(identifier: "論証集")
        for _ in 0..<4 {
            if let icon = icons.allElementsBoundByIndex.first(where: { $0.isHittable }) { icon.tap(); return }
            springboard.swipeLeft(); sleep(1)
        }
        shot("NG_\(name)_アイコン")
        XCTFail("ホーム画面の「論証集」が押せない")
    }

    /// 枠の中で、横に隣り合う点の明るさの差がいちばん大きい所（字の縁）。ぼけるほど小さい
    func sharpness(_ frame: CGRect) -> Int {
        guard let image = XCUIScreen.main.screenshot().image.cgImage else { return 0 }
        let scale = CGFloat(image.width) / springboard.frame.width
        // 絵文字を除いた、字の所だけ
        let area = CGRect(x: (frame.minX + frame.width * 0.35) * scale, y: (frame.minY + 6) * scale, width: frame.width * 0.55 * scale, height: (frame.height - 12) * scale).integral
        guard let part = image.cropping(to: area) else { return 0 }
        let w = part.width, h = part.height
        var gray = [UInt8](repeating: 0, count: w * h)
        let context = CGContext(data: &gray, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
        context?.draw(part, in: CGRect(x: 0, y: 0, width: w, height: h))
        var edge = 0
        for y in 0..<h { for x in 1..<w { edge = max(edge, abs(Int(gray[y * w + x]) - Int(gray[y * w + x - 1]))) } }
        return edge
    }
}
