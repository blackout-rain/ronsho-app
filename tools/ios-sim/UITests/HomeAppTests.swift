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

    /// ホーム画面から開き、長いページ（⚙️ その他）を下にスクロールして撮る。SHOT_NAME は写真の名前の頭
    func test2_scroll() {
        let name = env["SHOT_NAME"] ?? "now"
        // 追加した直後に初めて開くと、しばらく白い画面のままになる。タブが出るまで待ち、出なければ開き直す
        let tab = webapp.buttons.matching(NSPredicate(format: "label CONTAINS %@", "その他")).firstMatch
        for n in 1...3 {
            openFromHome(name)
            if tab.waitForExistence(timeout: 60) { break }
            print("MEASURE 開き直し \(n)"); shot("\(name)_白い画面\(n)")
            webapp.terminate(); sleep(2)
        }
        shot("\(name)_1_開いた所")
        XCTAssertTrue(tab.exists, "開いてもタブが出ない")
        // 出てすぐは押しても効かないことがあるので、「その他」の中身が出るまで押し直す
        let inside = webapp.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "表示テーマ")).firstMatch
        for n in 1...5 {
            tab.tap()
            if inside.waitForExistence(timeout: 8) { break }
            print("MEASURE タブを押し直し \(n)")
        }
        shot("\(name)_2_その他")
        XCTAssertTrue(inside.exists, "「その他」に切り替わらない")
        // タブの帯が上に貼り付くまでなぞる（なぞりが効かないことがある。貼り付かないまま測ると、必ず合格になってしまう）
        let first = webapp.buttons.matching(NSPredicate(format: "label CONTAINS %@", "論証一覧")).firstMatch
        let before = first.frame.minY
        for n in 0..<4 where first.frame.minY > 100 {
            if n % 2 == 0 {
                let from = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.8))
                from.press(forDuration: 0.05, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.35)))
            } else { webapp.swipeUp() }
            sleep(2)
        }
        shot("\(name)_3_スクロール")
        XCTAssertLessThan(first.frame.minY, 100, "スクロールしていない（はじめ \(before)）")
        // 1段目の字が、2段目と同じくらいくっきりしているか（iPad が時計の帯の下にかけるぼかしに隠れていないか）
        let up = sharpness(of: "論証一覧"), down = sharpness(of: "過去問ログ")
        let ratio = down.edge > 0 ? Double(up.edge) / Double(down.edge) : 0
        print("MEASURE \(name)：1段目の上端 \(up.top)px・くっきり度 \(up.edge)／2段目 \(down.edge)＝\(String(format: "%.2f", ratio))")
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

    /// タブの中で、横に隣り合う点の明るさの差がいちばん大きい所（字の縁）。ぼけるほど小さい
    func sharpness(of tab: String) -> (top: CGFloat, edge: Int) {
        let frame = webapp.buttons.matching(NSPredicate(format: "label CONTAINS %@", tab)).firstMatch.frame
        guard let image = XCUIScreen.main.screenshot().image.cgImage else { return (frame.minY, 0) }
        let scale = CGFloat(image.width) / springboard.frame.width
        // 絵文字を除いた、字の所だけ
        let area = CGRect(x: (frame.minX + frame.width * 0.35) * scale, y: (frame.minY + 6) * scale, width: frame.width * 0.55 * scale, height: (frame.height - 12) * scale).integral
        guard let part = image.cropping(to: area) else { return (frame.minY, 0) }
        let w = part.width, h = part.height
        var gray = [UInt8](repeating: 0, count: w * h)
        let context = CGContext(data: &gray, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
        context?.draw(part, in: CGRect(x: 0, y: 0, width: w, height: h))
        var edge = 0
        for y in 0..<h { for x in 1..<w { edge = max(edge, abs(Int(gray[y * w + x]) - Int(gray[y * w + x - 1]))) } }
        return (frame.minY, edge)
    }
}
