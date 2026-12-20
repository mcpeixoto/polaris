import Foundation
import Testing
@testable import PolarisCore

@MainActor
@Suite("The remembered workspace")
struct RememberedWorkspaceTests {
    private let workspaces = [FixtureData.workspace, FixtureData.secondWorkspace]

    /// A throwaway defaults suite per test, so nothing reads or writes the host's.
    private func freshDefaults() -> UserDefaults {
        let name = "polaris.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    private func launch(_ defaults: UserDefaults) async -> (AppModel, FixturePolarisClient) {
        let api = FixturePolarisClient(workspaces: workspaces)
        let model = AppModel(
            environment: .localDevelopment,
            api: api,
            socketConnector: nil,
            preferences: defaults
        )
        await model.start()
        return (model, api)
    }

    private func openWorkspaceId(_ model: AppModel) -> String? {
        if case .ready(let viewer) = model.phase { return viewer.workspace.id }
        return nil
    }

    @Test("a first launch opens the first workspace and remembers it")
    func firstLaunch() async {
        let defaults = freshDefaults()
        let (model, _) = await launch(defaults)

        #expect(openWorkspaceId(model) == "w1")
        #expect(WorkspacePreference.load(defaults: defaults) == "w1")
    }

    @Test("a switch is remembered, and the next launch reopens that workspace")
    func relaunchReopensSaved() async {
        let defaults = freshDefaults()
        let (model, _) = await launch(defaults)

        let failure = await model.switchWorkspace(to: FixtureData.secondWorkspace)
        #expect(failure == nil)
        #expect(openWorkspaceId(model) == "w2")
        #expect(WorkspacePreference.load(defaults: defaults) == "w2")

        // A cold start: a new model and a new client over the same defaults.
        let (relaunched, api) = await launch(defaults)
        #expect(openWorkspaceId(relaunched) == "w2")
        #expect(await api.currentWorkspace.id == "w2")
    }

    @Test("a remembered workspace the account no longer belongs to falls back to the first")
    func staleIdFallsBack() async {
        let defaults = freshDefaults()
        WorkspacePreference.save("gone", defaults: defaults)

        let (model, api) = await launch(defaults)

        #expect(openWorkspaceId(model) == "w1")
        #expect(await api.currentWorkspace.id == "w1")
        // Overwritten, so the dead id is not consulted on every launch from now on.
        #expect(WorkspacePreference.load(defaults: defaults) == "w1")
    }

    @Test("pick prefers the saved id and falls back to the first")
    func pick() {
        let defaults = freshDefaults()
        #expect(WorkspacePreference.pick(from: workspaces, defaults: defaults)?.id == "w1")
        WorkspacePreference.save("w2", defaults: defaults)
        #expect(WorkspacePreference.pick(from: workspaces, defaults: defaults)?.id == "w2")
        #expect(WorkspacePreference.pick(from: [FixtureData.workspace], defaults: defaults)?.id == "w1")
        #expect(WorkspacePreference.pick(from: [], defaults: defaults) == nil)
    }
}
