import XCTest

/// The workspace switcher on My Issues, and that a relaunch reopens what was picked.
///
/// `-qa-two-workspaces` gives the fixture account a second workspace, "Side Project". The
/// fixture app remembers the choice in the simulator's standard defaults like the real one,
/// so the test never assumes which workspace a launch starts in — it switches, relaunches,
/// asserts, and switches back so the next run of anything else starts where it always did.
final class WorkspaceSwitcherTests: XCTestCase {
    private let long: TimeInterval = 60

    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-polaris-fixtures", "-qa-two-workspaces"]
        app.launch()
        return app
    }

    private func switcher(_ app: XCUIApplication) -> XCUIElement {
        app.buttons["issues.workspaceSwitcher"]
    }

    private func pick(_ urlKey: String, in app: XCUIApplication) {
        let button = switcher(app)
        XCTAssertTrue(button.waitForExistence(timeout: long), "My Issues should show the workspace switcher")
        button.tap()
        let option = app.buttons["workspacePicker.option.\(urlKey)"]
        XCTAssertTrue(option.waitForExistence(timeout: long), "the sheet should list workspace \(urlKey)")
        XCTAssertTrue(app.buttons["workspaceSwitcher.new"].exists, "the sheet offers a new workspace")
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = "workspace-switcher-\(urlKey)"
        attachment.lifetime = .keepAlways
        add(attachment)
        option.tap()
        // The sheet closes once the switch has landed.
        XCTAssertTrue(option.waitForNonExistence(timeout: long), "picking a workspace should close the sheet")
    }

    func testSwitchFromHomeSurvivesRelaunch() {
        let app = launch()
        pick("side", in: app)
        XCTAssertTrue(
            switcher(app).label.contains("Side Project"),
            "the home switcher should name the workspace just picked, read \(switcher(app).label)"
        )

        app.terminate()
        let relaunched = launch()
        XCTAssertTrue(switcher(relaunched).waitForExistence(timeout: long))
        XCTAssertTrue(
            switcher(relaunched).label.contains("Side Project"),
            "a relaunch should reopen the last workspace, read \(switcher(relaunched).label)"
        )

        pick("peixotolabs", in: relaunched)
        XCTAssertTrue(switcher(relaunched).label.contains("Peixoto Labs"))
    }
}
