import SwiftUI

/// The strip above the message that carried an agent switch (the owner's pick C, 2026-12-09, `.local/designs/phone-handoff-strip-2026-12-09/`):
/// one line, `── ⇄ 已交接  ✱ Codex → ✱ Claude ──`, as the Desktop draws its row. It does not wrap, tap or expand: the rules give way first, then the
/// names are cut. The two agents are the plugin's (`conversation.handoff`); nothing here says more than they do.
struct HandoffStrip: View {
    let handoff: TranscriptHandoff
    /// 待交接 (2026-12-14, the owner: 「把待交接逻辑做上」): the same line after the last message while another agent is chosen and nothing has carried the switch yet.
    var isPending = false

    var body: some View {
        HStack(spacing: 8) {
            rule
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    DuduIcon(.handoff, size: 13, strokeWidth: 1.8, scalesStroke: true)
                    Text(isPending ? L10n.text("待交接") : L10n.text("已交接"))
                        .font(.system(size: 13, weight: .medium))
                        .lineLimit(1)
                        .fixedSize()
                }
                .foregroundStyle(DuduStyle.chatTertiary)
                HandoffEndpoint(side: handoff.from)
                DuduIcon(.handoffTo, size: 12, strokeWidth: 1.8, scalesStroke: true)
                    .foregroundStyle(DuduStyle.chatTertiary)
                    .padding(.horizontal, 2)
                HandoffEndpoint(side: handoff.to)
            }
            .layoutPriority(1)
            rule
        }
        .frame(height: 24)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(isPending
            ? L10n.text("待交接，从 {0} 到 {1}", handoff.from.name, handoff.to.name)
            : L10n.text("已交接，从 {0} 到 {1}", handoff.from.name, handoff.to.name))
    }

    private var rule: some View {
        Rectangle()
            .fill(DuduStyle.chatDivider)
            .frame(height: 0.5)
            .frame(maxWidth: .infinity)
    }
}

/// One of the two agents: its mark, then its name in the conversation's ink, the same for every agent (owner, 2026-12-09: 「统一成墨色」; the app colours no other name by its mark), on one line.
private struct HandoffEndpoint: View {
    let side: TranscriptHandoff.Side

    var body: some View {
        let agent = SessionAgent(rawValue: side.agent)
        HStack(spacing: 6) {
            if let agent { AgentLogo(agent: agent, size: 14) }
            Text(side.name)
                .font(.system(size: 13))
                .foregroundStyle(DuduStyle.chatInk)
                .lineLimit(1)
        }
    }
}
