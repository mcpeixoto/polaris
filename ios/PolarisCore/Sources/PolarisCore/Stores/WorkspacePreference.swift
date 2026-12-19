import Foundation

/// The workspace this install opened last, so a cold start goes back to it.
///
/// Every launch used to open `session.workspaces.first`, so someone who lives in their second
/// workspace switched back to it by hand every morning. Device-local `UserDefaults` like the
/// server address: an id is not a secret, and it has to be readable before the viewer loads.
/// Kept across sign-out on purpose — signing back in to the same account should land where
/// you were, and an id that belongs to another account matches nothing and falls through.
public enum WorkspacePreference {
    public static let storageKey = "polaris.workspace"

    public static func load(defaults: UserDefaults = .standard) -> String? {
        guard let id = defaults.string(forKey: storageKey), !id.isEmpty else { return nil }
        return id
    }

    public static func save(_ id: String, defaults: UserDefaults = .standard) {
        defaults.set(id, forKey: storageKey)
    }

    public static func clear(defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: storageKey)
    }

    /// The remembered workspace if the account still belongs to it, otherwise the first.
    ///
    /// A workspace you were removed from, or one that was deleted, must not strand a launch:
    /// the first is what this app opened before it remembered anything.
    public static func pick(from workspaces: [Workspace], defaults: UserDefaults = .standard) -> Workspace? {
        if let saved = load(defaults: defaults), let match = workspaces.first(where: { $0.id == saved }) {
            return match
        }
        return workspaces.first
    }
}
