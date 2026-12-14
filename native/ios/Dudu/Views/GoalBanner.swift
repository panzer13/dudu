import SwiftUI

/// The session's ongoing goal, docked above the composer like DSH's goal bar. The desktop's three
/// small icon buttons are hard to hit on a phone, so pause/resume, edit and clear sit behind one
/// "..." menu with a full-size target, and tapping the text expands a long objective.
struct GoalBanner: View {
    let goal: SessionGoal
    let isWorking: Bool
    let onPauseResume: () -> Void
    let onEdit: () -> Void
    let onClear: () -> Void
    var onOverlayHeightChange: (CGFloat) -> Void = { _ in }
    @State private var expanded = false
    @State private var panelHeight: CGFloat = 44

    private var summary: Text {
        Text(goal.title).fontWeight(.semibold).foregroundColor(DuduStyle.chatInk)
            + Text("  \(goal.objective)").foregroundColor(DuduStyle.chatTertiary)
    }

    var body: some View {
        // Its real height in the bar: drawn upwards from a 44 pt slot it lay outside the bar, where a phone gets no touch, and pushed the task
        // card there too (owner, 2026-12-15). What it adds when open is reported so that the history's inset leaves it out.
        panel
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { panelHeight = $0 }
            .onChange(of: overlayHeight, initial: true) { _, height in
                onOverlayHeightChange(height)
            }
            .onDisappear { onOverlayHeightChange(0) }
    }

    private var overlayHeight: CGFloat {
        expanded ? max(0, panelHeight - 44) : 0
    }

    private static let firstLineInset = max(0, (22 - UIFont.systemFont(ofSize: 14).lineHeight) / 2)

    private var panel: some View {
        HStack(alignment: .top, spacing: 0) {
            Button {
                withAnimation(.easeOut(duration: 0.18)) { expanded.toggle() }
            } label: {
                HStack(alignment: .top, spacing: 8) {
                    DuduIcon(.goal, size: 16, scalesStroke: true)
                        .foregroundStyle(goal.isPaused ? DuduStyle.chatTertiary : DuduStyle.chatSecondary)
                        .frame(height: 22)
                    summary
                        .font(.system(size: 14))
                        .lineLimit(expanded ? 12 : 1)
                        .truncationMode(.tail)
                        .multilineTextAlignment(.leading)
                        // The first line is centred on the icon's 22 pt row; top-aligned it sat about 3 pt high (owner, 2026-12-15).
                        .padding(.top, Self.firstLineInset)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.leading, 14)
                .padding(.vertical, 11)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.text("{0}，{1}", "\(goal.title)", "\(goal.objective)"))
            .accessibilityIdentifier("goal.banner")

            Menu {
                Button {
                    onPauseResume()
                } label: {
                    Label(goal.isPaused ? L10n.text("恢复目标") : L10n.text("暂停目标"), systemImage: goal.isPaused ? "play.circle" : "pause.circle")
                }
                .accessibilityIdentifier("goal.toggle")
                Button(action: onEdit) {
                    Label(L10n.text("编辑目标"), systemImage: "square.and.pencil")
                }
                .accessibilityIdentifier("goal.edit")
                Button(role: .destructive, action: onClear) {
                    DuduLabel(L10n.text("清除目标"), icon: .trash)
                }
                .accessibilityIdentifier("goal.clear")
            } label: {
                Group {
                    if isWorking {
                        DuduLoadingRing(size: 16)
                    } else {
                        DuduIcon(.options, size: 20)
                    }
                }
                .foregroundStyle(DuduStyle.chatSecondary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            // The menu's own icons take the ink, like every other icon.
            .tint(DuduStyle.ink)
            .disabled(isWorking)
            .accessibilityLabel(L10n.text("目标操作"))
            .accessibilityIdentifier("goal.menu")
        }
        // The system's own glass, as the to-do cards and the composer (owner, 2026-12-14).
        .duduGlass(in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

struct GoalEditorSheet: View {
    let isSaving: Bool
    let error: String?
    let onSave: (String) -> Void
    let onClose: () -> Void
    @State private var objective: String
    @FocusState private var isFocused: Bool

    init(objective: String, isSaving: Bool, error: String?, onSave: @escaping (String) -> Void, onClose: @escaping () -> Void) {
        self.isSaving = isSaving
        self.error = error
        self.onSave = onSave
        self.onClose = onClose
        _objective = State(initialValue: objective)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                TextEditor(text: $objective)
                    .font(.system(size: 16))
                    .foregroundStyle(DuduStyle.chatInk)
                    .scrollContentBackground(.hidden)
                    .padding(12)
                    .background(DuduStyle.sheet, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .focused($isFocused)
                    .disabled(isSaving)
                    .accessibilityLabel(L10n.text("目标"))
                    .accessibilityIdentifier("goal.editor.text")
                if let error {
                    Text(error)
                        .font(.system(size: 13))
                        .foregroundStyle(DuduStyle.chatError)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(20)
            .background(DuduStyle.canvas)
            .navigationTitle(L10n.text("编辑"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.text("取消"), action: onClose)
                        .disabled(isSaving)
                        .accessibilityIdentifier("goal.editor.cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        onSave(objective)
                    } label: {
                        if isSaving {
                            DuduLoadingRing()
                        } else {
                            Text(L10n.text("保存"))
                        }
                    }
                    .disabled(isSaving || objective.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityLabel(L10n.text("保存"))
                    .accessibilityIdentifier("goal.editor.save")
                }
            }
        }
        .interactiveDismissDisabled(isSaving)
        .onAppear { isFocused = true }
    }
}
