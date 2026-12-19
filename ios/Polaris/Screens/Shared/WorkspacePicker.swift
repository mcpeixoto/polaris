import SwiftUI
import PolarisCore

/// One button per workspace the account belongs to, with a checkmark on the open one.
///
/// Settings' menu and the switcher sheet on My Issues both use this, so the switch itself —
/// `AppModel.switchWorkspace(to:)`, which rebuilds every store and remembers the choice for
/// the next launch — is written once.
struct WorkspacePicker: View {
    enum Style {
        /// Bare buttons for a `Menu`, which draws its own rows and wants a `Label` to put the
        /// checkmark in.
        case menu
        /// Full-width rows for a `List`, checkmark trailing.
        case list
    }

    @Environment(AppModel.self) private var model
    let viewer: Viewer
    var style: Style = .menu
    /// Told about a switch that failed, for the caller to show where it has room.
    var onFailure: (PolarisError) -> Void = { _ in }
    /// Told once a switch has landed, so a sheet can close itself.
    var onSwitched: () -> Void = {}

    var body: some View {
        ForEach(viewer.workspaces) { workspace in
            let isCurrent = workspace.id == viewer.workspace.id
            Button {
                guard !isCurrent else {
                    onSwitched()
                    return
                }
                Task {
                    if let failure = await model.switchWorkspace(to: workspace) {
                        onFailure(failure)
                    } else {
                        onSwitched()
                    }
                }
            } label: {
                switch style {
                case .menu:
                    if isCurrent {
                        SwiftUI.Label(workspace.name, systemImage: "checkmark")
                    } else {
                        Text(workspace.name)
                    }
                case .list:
                    row(workspace, isCurrent: isCurrent)
                }
            }
            .disabled(model.isSwitchingWorkspace)
            .accessibilityAddTraits(isCurrent ? .isSelected : [])
            .accessibilityIdentifier("workspacePicker.option.\(workspace.urlKey)")
            .modifier(ListRowChrome(enabled: style == .list))
        }
    }

    private func row(_ workspace: Workspace, isCurrent: Bool) -> some View {
        HStack(spacing: Theme.Space.md) {
            WorkspaceMark(name: workspace.name)
            Text(workspace.name)
                .font(PolarisText.body)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
            Spacer(minLength: 0)
            if isCurrent {
                Image(systemName: "checkmark")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Theme.accentBright)
            }
        }
        .frame(minHeight: 36)
        .contentShape(Rectangle())
    }

    private struct ListRowChrome: ViewModifier {
        let enabled: Bool
        func body(content: Content) -> some View {
            if enabled {
                content
                    .listRowBackground(Color.clear)
                    .listRowSeparatorTint(Theme.hairline)
            } else {
                content
            }
        }
    }
}

/// The first letter of a workspace's name in a rounded square, the way the web sidebar marks
/// one. A glyph rather than a logo: workspaces have no uploaded icon yet.
struct WorkspaceMark: View {
    let name: String
    var size: CGFloat = 22

    var body: some View {
        Text(verbatim: initial)
            .font(.system(size: size * 0.5, weight: .semibold))
            .foregroundStyle(Theme.accentBright)
            .frame(width: size, height: size)
            .background(Theme.accentTint)
            .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.sm, style: .continuous))
            .accessibilityHidden(true)
    }

    private var initial: String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).first.map { String($0).uppercased() } ?? "?"
    }
}

/// The sheet behind the workspace name on My Issues: every workspace, and a way to a new one.
///
/// Creating and joining go to the web. Joining needs an invite link, which arrives by email
/// and opens in a browser anyway; the native create screen belongs to onboarding and assumes
/// there is no workspace open to tear down.
struct WorkspaceSwitcherSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let viewer: Viewer
    @State private var failure: PolarisError?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    WorkspacePicker(
                        viewer: viewer,
                        style: .list,
                        onFailure: { error in
                            withAnimation(Theme.easing(0.3)) { failure = error }
                        },
                        onSwitched: { dismiss() }
                    )
                    if let failure {
                        InlineErrorLabel(text: failure.displayMessage)
                            .listRowBackground(Color.clear)
                    }
                }
                Section {
                    Button {
                        openURL(Self.newWorkspaceURL(base: model.apiBaseURL))
                    } label: {
                        HStack(spacing: Theme.Space.md) {
                            Image(systemName: "plus")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(Theme.textSecondary)
                                .frame(width: 22)
                                .accessibilityHidden(true)
                            Text("Create or join workspace")
                                .font(PolarisText.body)
                                .foregroundStyle(Theme.textPrimary)
                            Spacer(minLength: 0)
                            Image(systemName: "arrow.up.right")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(Theme.textTertiary)
                                .accessibilityHidden(true)
                        }
                        .frame(minHeight: 36)
                        .contentShape(Rectangle())
                    }
                    .listRowBackground(Color.clear)
                    .listRowSeparatorTint(Theme.hairline)
                    .accessibilityIdentifier("workspaceSwitcher.new")
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Theme.background)
            .overlay {
                if model.isSwitchingWorkspace {
                    ProgressView().tint(Theme.textSecondary)
                }
            }
            .navigationTitle(Text("Workspaces"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    /// The web's new-workspace page on the server this install talks to, so a self-hosted
    /// install is not sent to the hosted cloud.
    static func newWorkspaceURL(base: URL) -> URL {
        base.appending(path: "workspaces/new")
    }
}
