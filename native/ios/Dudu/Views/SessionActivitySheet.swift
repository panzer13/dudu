import SwiftUI

/// Approved 2026-11-12: two independent sheets, white 22pt cards and the existing native Menu entrance.
/// Only what is going on is listed; the rest is folded into rows that stay closed until they are tapped (owner, 2026-12-23: 「不活跃的应该折叠起来」; `.local/designs/activity-fold-2026-12-23/`).
struct SessionActivitySheet: View {
    let request: SessionActivityRequest
    @ObservedObject var store: DuduStore
    let onOpenChild: (SessionSummary) -> Void
    @StateObject private var model: SessionActivityModel
    @State private var selectedJobID: String?
    @State private var expandedTaskID: String?
    @State private var openFolds: Set<Fold> = []
    @State private var contentHeight: CGFloat = 300
    /// The height follows the content (a folded row opening, members arriving); the selection moves with it, or the sheet would lose its detent.
    @State private var detent: PresentationDetent = .height(330)
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    #if DEBUG && targetEnvironment(simulator)
    @State private var reviewStopped = false
    #endif

    init(request: SessionActivityRequest, store: DuduStore, onOpenChild: @escaping (SessionSummary) -> Void) {
        self.request = request
        self.store = store
        self.onOpenChild = onOpenChild
        _model = StateObject(wrappedValue: SessionActivityModel(computerID: request.computerID, sessionID: request.session.id))
    }

    private enum Fold { case ended, pendingTasks, completedTasks }

    private struct Reading: Equatable {
        let connection: Int?
        let jobID: String?
    }

    private var job: SessionBackgroundJob? { model.jobs.first { $0.id == selectedJobID } }

    private var activeConnection: Int? {
        scenePhase == .active && store.status == .connected ? store.connectionRevision : nil
    }

    private var sheetHeight: CGFloat {
        if selectedJobID != nil { return 600 }
        return min(600, max(request.panel == .jobs ? 260 : 200, 106 + contentHeight))
    }

    /// How many run, as the menu says it.
    private var runningSubagents: Int? {
        guard request.panel == .team, let count = model.subagents?.filter(\.isRunning).count, count > 0 else { return nil }
        return count
    }

    var body: some View {
        QuickSheetPage(
            title: request.panel.title,
            count: runningSubagents,
            onBack: selectedJobID == nil ? nil : { selectedJobID = nil },
            onClose: { dismiss() },
            centersTitle: true,
            loading: request.panel == .jobs && selectedJobID == nil && !model.hasJobs,
            actions: {}, filters: {}
        ) {
            Group {
                if request.panel == .team { teamList }
                else if let job { jobDetail(job) }
                else { jobsList }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                if selectedJobID == nil { contentHeight = height }
            }
        } footer: {}
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(DuduStyle.sheet)
        .presentationDetents([.height(sheetHeight), .large], selection: $detent)
        .onChange(of: sheetHeight, initial: true) { _, height in
            if detent != .large { detent = .height(height) }
        }
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(28)
        .presentationBackground(DuduStyle.sheet)
        .task(id: Reading(connection: activeConnection, jobID: selectedJobID)) {
            guard activeConnection != nil else { return }
            await model.read(request, jobID: selectedJobID, using: store)
        }
        .accessibilityIdentifier("session.activity.\(request.panel.rawValue)")
        #if DEBUG && targetEnvironment(simulator)
        // The simulator has no finger: this does what a tap on the 已结束 row does.
        .onAppear { if ProcessInfo.processInfo.arguments.contains("-dudu-review-activity-ended") { openFolds = [.ended] } }
        .task(id: model.jobs.first?.id) {
            let args = ProcessInfo.processInfo.arguments
            guard args.contains("-dudu-ui-review"),
                  let index = args.firstIndex(of: "-dudu-review-sheet"), args.indices.contains(index + 1),
                  args[index + 1] == "job-detail", selectedJobID == nil,
                  let job = model.jobs.first else { return }
            selectedJobID = job.id
        }
        .task(id: model.isLoading) {
            guard ProcessInfo.processInfo.arguments.contains("-dudu-ui-review"),
                  ProcessInfo.processInfo.arguments.contains("-dudu-review-job-stop"),
                  !model.isLoading, !reviewStopped, let job else { return }
            reviewStopped = true
            await model.stop(job, request: request, using: store)
        }
        #endif
    }

    @ViewBuilder
    private var teamList: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let members = model.subagents {
                let current = members.filter(\.isCurrent)
                // The computer lists the first started first; of the ended ones the latest are looked for.
                let ended = Array(members.filter { !$0.isCurrent }.reversed())
                if members.isEmpty { emptyTeamCard("暂无子智能体") }
                if !current.isEmpty { teamCard(current) }
                folded(.ended, icon: .check, title: "已结束", count: ended.count, first: current.isEmpty) { teamCard(ended) }
            } else {
                teamLoading
            }
            HStack(spacing: 8) {
                DuduIcon(.listTodo, size: 18).foregroundStyle(DuduStyle.muted)
                Text(L10n.text("共享任务")).font(.system(size: 15, weight: .semibold))
            }
            .padding(.leading, 16)
            .padding(.top, 25)
            .padding(.bottom, 18)
            .accessibilityAddTraits(.isHeader)
            if let tasks = model.sharedTasks {
                let running = tasks.filter(\.isRunning), pending = tasks.filter(\.isPending), completed = tasks.filter(\.isCompleted)
                if tasks.isEmpty { emptyTeamCard("暂无共享任务") }
                if !running.isEmpty { sharedTaskCard(running) }
                folded(.pendingTasks, icon: .stateIdle, title: "待处理", count: pending.count, first: running.isEmpty) { sharedTaskCard(pending) }
                folded(.completedTasks, icon: .check, title: "已完成", count: completed.count, first: running.isEmpty && pending.isEmpty) { sharedTaskCard(completed) }
            } else {
                teamLoading
            }
        }
    }

    /// Rows that are not going on: one row under what is, opening their card below it.
    @ViewBuilder
    private func folded<Rows: View>(
        _ fold: Fold, icon: DuduGlyph, title: String, count: Int, first: Bool, @ViewBuilder rows: () -> Rows
    ) -> some View {
        if count > 0 {
            SheetFoldRow(icon: icon, title: L10n.text(title), count: count, isOpen: openFolds.contains(fold)) {
                openFolds.formSymmetricDifference([fold])
            }
            .padding(.top, first ? 0 : 14)
            if openFolds.contains(fold) { rows().padding(.top, 10) }
        }
    }

    private var teamLoading: some View {
        cardBackground {
            DuduLoadingRing()
                .frame(maxWidth: .infinity, minHeight: 116)
        }
    }

    private func emptyTeamCard(_ title: String) -> some View {
        cardBackground {
            Text(L10n.text(title)).font(.system(size: 15)).foregroundStyle(DuduStyle.muted)
                .frame(maxWidth: .infinity, minHeight: 58)
        }
    }

    private func cardBackground<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .background(Color.white, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    @ViewBuilder
    private func openable<Label: View>(_ member: SessionTeamMember, @ViewBuilder label: () -> Label) -> some View {
        let content = label()
        if member.canOpen {
            Button {
                dismiss()
                onOpenChild(member.session)
            } label: { content }
            .buttonStyle(DuduRowButtonStyle())
        } else {
            content
        }
    }

    private func teamCard(_ members: [SessionTeamMember]) -> some View {
        cardBackground {
            VStack(spacing: 0) {
                ForEach(Array(members.enumerated()), id: \.element.id) { index, member in
                    if index > 0 { Divider().padding(.leading, 48).padding(.trailing, 16) }
                    openable(member) {
                        HStack(spacing: 12) {
                            SessionSubagentMark(running: member.isRunning, completed: member.isCompleted)
                            Text(member.displayName)
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(DuduStyle.ink)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            memberDuration(member)
                            if member.canOpen {
                                DuduIcon(.right, size: 14).foregroundStyle(DuduStyle.muted)
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)
                        .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                }
            }
        }
    }

    private func sharedTaskCard(_ tasks: [SessionSharedTask]) -> some View {
        cardBackground {
            VStack(spacing: 0) {
                ForEach(Array(tasks.enumerated()), id: \.element.id) { index, task in
                    if index > 0 { Divider().padding(.leading, 48).padding(.trailing, 16) }
                    let expanded = expandedTaskID == task.id
                    Button {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            expandedTaskID = expanded ? nil : task.id
                        }
                    } label: {
                        HStack(spacing: 12) {
                            SessionSubagentMark(running: task.isRunning, completed: task.isCompleted, blocked: task.isBlocked)
                            Text(task.subject)
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(DuduStyle.ink)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            DuduIcon(expanded ? .up : .down, size: 16).foregroundStyle(DuduStyle.muted)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)
                        .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(DuduRowButtonStyle())
                    .accessibilityValue(L10n.text(expanded ? "点按收起" : "点按展开"))
                    if expanded {
                        VStack(alignment: .leading, spacing: 16) {
                            HStack(alignment: .top, spacing: 8) {
                                Text(L10n.text("负责人")).font(.system(size: 12)).foregroundStyle(DuduStyle.muted)
                                Text(task.owner).font(.system(size: 13)).foregroundStyle(DuduStyle.chatSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            if !task.description.isEmpty {
                                Text(task.description).font(.system(size: 14))
                                    .foregroundStyle(DuduStyle.chatSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.leading, 48)
                        .padding(.trailing, 16)
                        .padding(.top, 4)
                        .padding(.bottom, 22)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func memberDuration(_ member: SessionTeamMember) -> some View {
        if member.isRunning && scenePhase == .active {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                durationText(member, at: context.date)
            }
        } else {
            durationText(member, at: .now)
        }
    }

    private func durationText(_ member: SessionTeamMember, at date: Date) -> some View {
        Group {
            if let elapsed = member.elapsed(at: date) {
                Text(elapsed).font(.system(size: 12)).foregroundStyle(DuduStyle.muted)
                    .monospacedDigit().lineLimit(1).fixedSize()
            }
        }
    }

    @ViewBuilder
    private var jobsList: some View {
        if model.jobs.isEmpty {
            if !model.hasJobs { loading }
            else if model.failure == nil {
                VStack(spacing: 20) {
                    DuduIcon(.stateWorking, size: 26).foregroundStyle(DuduStyle.muted)
                    Text(L10n.text("暂无后台任务"))
                        .font(.system(size: 15))
                        .foregroundStyle(DuduStyle.muted)
                }
                .frame(maxWidth: .infinity, minHeight: 160)
            }
        } else {
            let live = model.jobs.filter(\.isLive), ended = model.jobs.filter { !$0.isLive }
            VStack(spacing: 0) {
                if !live.isEmpty { jobsCard(live) }
                folded(.ended, icon: .check, title: "已结束", count: ended.count, first: live.isEmpty) { jobsCard(ended) }
            }
        }
    }

    /// One card, one line of state per job: the mark says running / finished / failed, the time sits on the right.
    private func jobsCard(_ jobs: [SessionBackgroundJob]) -> some View {
        cardBackground {
            VStack(spacing: 0) {
                ForEach(Array(jobs.enumerated()), id: \.element.id) { index, job in
                    if index > 0 { Divider().padding(.leading, 48) }
                    Button { selectedJobID = job.id } label: {
                        HStack(spacing: 12) {
                            jobMark(job, size: 20).frame(width: 20, height: 20)
                            Text(job.title)
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(DuduStyle.ink)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: 8)
                            jobTrailing(job)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)
                        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(DuduRowButtonStyle())
                }
            }
        }
    }

    @ViewBuilder
    private func jobTrailing(_ job: SessionBackgroundJob) -> some View {
        if job.isLive && scenePhase == .active {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                trailingText(job, at: context.date)
            }
        } else {
            trailingText(job, at: .now)
        }
    }

    /// Only a job that did not simply finish says its state in words; the others show how long they ran.
    private func trailingText(_ job: SessionBackgroundJob, at date: Date) -> some View {
        let finishedWell = job.isLive || job.status == "completed"
        return Text(finishedWell ? job.elapsed(at: date) : "\(job.statusText) · \(job.elapsed(at: date))")
            .font(.system(size: 13))
            .foregroundStyle(finishedWell || job.status == "killed" ? DuduStyle.chatSecondary : DuduStyle.chatError)
            .monospacedDigit()
            .lineLimit(1)
            .fixedSize()
    }

    private var loading: some View {
        Color.clear.frame(height: 140)
    }

    @ViewBuilder
    private func jobStatus(_ job: SessionBackgroundJob) -> some View {
        if job.isLive && scenePhase == .active {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                statusText(job, at: context.date)
            }
        } else {
            statusText(job, at: .now)
        }
    }

    private func statusText(_ job: SessionBackgroundJob, at date: Date) -> some View {
        Text("\(job.statusText) · \(job.elapsed(at: date))")
            .font(.system(size: 13))
            .foregroundStyle(DuduStyle.chatSecondary)
            .monospacedDigit()
    }

    @ViewBuilder
    private func jobMark(_ job: SessionBackgroundJob, size: CGFloat) -> some View {
        if job.isLive {
            SessionJobRunningMark(size: size)
        } else if job.status == "completed" {
            DuduIcon(.check, size: size).foregroundStyle(DuduStyle.muted)
        } else if job.status == "killed" {
            DuduIcon(.stateIdle, size: size).foregroundStyle(DuduStyle.chatSecondary)
        } else {
            DuduIcon(.stateFailed, size: size).foregroundStyle(DuduStyle.chatError)
        }
    }

    private func jobDetail(_ job: SessionBackgroundJob) -> some View {
        VStack(alignment: .leading, spacing: 22) {
            VStack(alignment: .leading, spacing: 12) {
                Text(job.title)
                    .font(.system(size: 21, weight: .semibold))
                    .foregroundStyle(DuduStyle.ink)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    jobMark(job, size: 15)
                    jobStatus(job)
                }
            }
            HStack {
                Text(L10n.text("开始时间")).foregroundStyle(DuduStyle.ink)
                Spacer(minLength: 12)
                Text(job.startTime).foregroundStyle(DuduStyle.chatSecondary)
            }
            .font(.system(size: 15))
            .padding(16)
            .frame(minHeight: 52)
            .background(Color.white, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(L10n.text("输出"))
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(DuduStyle.chatSecondary)
                    if !model.hasOutput { DuduLoadingRing(size: 12) }
                }
                .padding(.leading, 16)
                ScrollView(.horizontal) {
                    Text(model.output.isEmpty ? "—" : model.output)
                        .font(.system(size: 13, design: .monospaced))
                        .foregroundStyle(DuduStyle.ink)
                        .textSelection(.enabled)
                        .padding(16)
                        .frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
                }
                .background(Color.white, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            }
            if job.isLive {
                Button {
                    Task { await model.stop(job, request: request, using: store) }
                } label: {
                    HStack(spacing: 10) {
                        if model.stoppingID == job.id || job.status == "stopping" {
                            DuduLoadingRing(size: 16)
                        } else {
                            DuduIcon(.jobStop, size: 14)
                        }
                        Text(L10n.text("停止")).font(.system(size: 16, weight: .medium))
                    }
                    .foregroundStyle(DuduStyle.chatError)
                    .frame(maxWidth: .infinity, minHeight: 52)
                    .contentShape(Rectangle())
                }
                .disabled(model.stoppingID != nil || job.status == "stopping")
                .buttonStyle(DuduRowButtonStyle())
                .background(Color.white, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            }
        }
    }
}

private struct SessionSubagentMark: View {
    let running: Bool
    let completed: Bool
    var blocked = false

    var body: some View {
        Group {
            if running {
                SessionJobRunningMark(size: 14)
            } else {
                Circle()
                    .fill(completed ? Color(red: 34.0 / 255, green: 197.0 / 255, blue: 94.0 / 255)
                          : blocked ? DuduStyle.chatWarning
                          : Color(red: 156.0 / 255, green: 163.0 / 255, blue: 175.0 / 255))
                    .frame(width: 6, height: 6)
            }
        }
        .frame(width: 20, height: 20)
        .accessibilityHidden(true)
    }
}

private struct SessionJobRunningMark: View {
    let size: CGFloat
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var turning = false

    private var animates: Bool { scenePhase == .active && !reduceMotion }

    var body: some View {
        DuduIcon(.stateWorking, size: size)
            .foregroundStyle(DuduStyle.chatSecondary)
            .rotationEffect(.degrees(animates && turning ? 360 : 0))
            .animation(animates ? .linear(duration: 1).repeatForever(autoreverses: false) : nil, value: turning)
            .onChange(of: animates, initial: true) { _, active in turning = active }
            .accessibilityHidden(true)
    }
}
