import SwiftUI

/// The conversation's three-dot menu. Each row reads what the sheet it opens reads, and counts only what is running now (a scheduled task: switched on), never everything there has been.
struct SessionActivityMenu: View {
    @ObservedObject var store: DuduStore
    @ObservedObject var tasks: TasksModel
    let session: SessionSummary
    let computerID: String
    let dismiss: () -> Void
    let open: (SessionActivityPanel) -> Void

    @StateObject private var team: SessionActivityModel
    @StateObject private var jobs: SessionActivityModel

    init(
        store: DuduStore, tasks: TasksModel, session: SessionSummary, computerID: String,
        dismiss: @escaping () -> Void, open: @escaping (SessionActivityPanel) -> Void
    ) {
        self.store = store
        self.tasks = tasks
        self.session = session
        self.computerID = computerID
        self.dismiss = dismiss
        self.open = open
        _team = StateObject(wrappedValue: SessionActivityModel(computerID: computerID, sessionID: session.id))
        _jobs = StateObject(wrappedValue: SessionActivityModel(computerID: computerID, sessionID: session.id))
    }

    private var connected: Bool { store.status == .connected }
    /// `nil` until the computer has said it once: no number is drawn then, a 0 would say that nothing runs.
    private var subagentCount: Int? { team.subagents?.filter(\.isRunning).count }
    private var jobCount: Int? { jobs.hasJobs ? jobs.jobs.filter(\.isLive).count : nil }
    private var taskCount: Int? {
        tasks.state == .loaded || !tasks.tasks.isEmpty
            ? tasks.tasks.filter { $0.isActive && $0.belongs(toSession: session.id) }.count : nil
    }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture(perform: dismiss)
                .accessibilityHidden(true)

            panel
                .padding(.top, DuduLayout.toolbarHeight + 10)
                .padding(.trailing, DuduLayout.toolbarHorizontalPadding)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape, dismiss)
        .task(id: "\(store.status)/\(store.connectionRevision)") { await read(.team, model: team) }
        .task(id: "\(store.status)/\(store.connectionRevision)") { await read(.jobs, model: jobs) }
        .task(id: store.status) { await tasks.refresh(using: store) }
    }

    private var panel: some View {
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        return VStack(spacing: 0) {
            row(.team, icon: .team, count: subagentCount, showsRunning: true)
            divider
            row(.jobs, icon: .plugins, count: jobCount, showsRunning: true)
            divider
            row(.tasks, icon: .schedule, count: taskCount)
        }
        .padding(.vertical, 8)
        .frame(minWidth: 218)
        .fixedSize(horizontal: true, vertical: false)
        .background(.white, in: shape)
        .overlay(shape.strokeBorder(DuduStyle.line, lineWidth: 0.65).allowsHitTesting(false))
        .clipShape(shape)
        .shadow(color: .black.opacity(0.15), radius: 14, y: 6)
    }

    private var divider: some View {
        Rectangle().fill(DuduStyle.line).frame(height: 0.5).padding(.horizontal, 14)
            .accessibilityHidden(true)
    }

    private func row(_ panel: SessionActivityPanel, icon: DuduGlyph, count: Int?, showsRunning: Bool = false) -> some View {
        let running = showsRunning && (count ?? 0) > 0
        let number = count?.formatted(.number.locale(L10n.locale)) ?? ""
        let accessibilityValue = [number, running ? L10n.text("运行中") : ""].filter { !$0.isEmpty }.joined(separator: " · ")
        return Button {
            dismiss()
            open(panel)
        } label: {
            HStack(spacing: 0) {
                Group {
                    if running { AgentWorkingRing() }
                    else { DuduIcon(icon, size: 20) }
                }
                .frame(width: 20, height: 20)
                .padding(.trailing, 14)
                Text(panel.title).font(.system(size: 17)).lineLimit(1)
                Spacer(minLength: 12)
                Text(verbatim: number)
                    .font(.system(size: 13))
                    .monospacedDigit()
                    .foregroundStyle(DuduStyle.scopeInk)
                    .frame(minWidth: 20, alignment: .trailing)
            }
            .foregroundStyle(DuduStyle.ink)
            .padding(.leading, 22)
            .padding(.trailing, 23)
            .frame(minHeight: 46)
            .contentShape(Rectangle())
        }
        .buttonStyle(DuduQuietPressStyle())
        .accessibilityLabel(panel.title)
        .accessibilityValue(accessibilityValue)
    }

    private func read(_ panel: SessionActivityPanel, model: SessionActivityModel) async {
        guard connected else { return }
        await model.read(SessionActivityRequest(panel: panel, computerID: computerID, session: session), jobID: nil, using: store)
    }
}
