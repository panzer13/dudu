import SwiftUI

struct ComputerConnectionView: View {
    @ObservedObject var store: DuduStore
    let computerID: String
    @State private var copiedRelayID: String?

    private var computer: Computer? { store.computers.first { $0.id == computerID } }
    private var isActive: Bool { store.activeComputer?.id == computerID }
    private var status: ConnectionStatus { isActive ? store.status : .disconnected }

    var body: some View {
        ScrollView {
            if let computer {
                let addresses = computer.connectionAddresses
                VStack(spacing: 22) {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 12) {
                            Text(L10n.text("连接状态"))
                            Spacer(minLength: 8)
                            connectionState(computer).fixedSize()
                        }
                        VStack(alignment: .leading, spacing: 6) {
                            Text(L10n.text("连接状态"))
                            connectionState(computer)
                        }
                    }
                    .padding(.vertical, 16)
                    .padding(.horizontal, 16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.white, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                    .accessibilityIdentifier("computer.connection.state")

                    if !addresses.isEmpty {
                        addressesCard(computer, addresses: addresses)
                    }

                    Button {
                        Task {
                            if isActive {
                                await store.reconnect()
                                if let failure = store.connectionFailure {
                                    TopToast.shared.showConnectionFailure(failure.localizedDescription)
                                }
                            } else { await store.selectComputer(computer) }
                        }
                    } label: {
                        HStack(spacing: 12) {
                            if status == .connecting {
                                DuduLoadingRing(size: 16)
                                    .frame(width: 22, height: 22)
                            } else {
                                DuduIcon(.reconnect, size: 22)
                            }
                            Text(status == .connecting ? L10n.text("正在连接…") : L10n.text("重新连接"))
                            Spacer()
                        }
                        .padding(.horizontal, 16)
                        .frame(minHeight: 58)
                        .background(.white, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                    }
                    .buttonStyle(DuduRowButtonStyle())
                    .disabled(status == .connecting)
                    .accessibilityIdentifier("computer.connection.reconnect")
                }
                .font(.system(size: 15))
                .foregroundStyle(DuduStyle.ink)
                .frame(maxWidth: 640)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 18)
                .padding(.top, 16)
                .padding(.bottom, 28)
            }
        }
        .task(id: copiedRelayID) {
            guard copiedRelayID != nil else { return }
            do { try await Task.sleep(for: .seconds(2)); copiedRelayID = nil } catch { }
        }
        .background(DuduStyle.settingsBackground.ignoresSafeArea())
        .navigationBarBackButtonHidden(false)
        .minimalBackButton()
        .tint(DuduStyle.ink)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(DuduStyle.settingsBackground, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text(computer?.name ?? "").font(.system(size: 16, weight: .semibold))
            }
        }
    }

    private func connectionState(_ computer: Computer) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if status != .connecting {
                // The dot's middle on the middle of the characters: on the baseline it sat 3.5pt low against Chinese text (owner, 2026-12-09, the centred one of `.local/designs/relay-phone-2026-12-09/boards/board-dot-v1.png`).
                Circle().fill(status == .connected ? Color.green : DuduStyle.muted).frame(width: 6, height: 6)
                    .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 1.5 }
            }
            Text(status == .connected ? L10n.text("已连接 · {0}", "\(computer.shortAddress)")
                 : status == .connecting ? L10n.text("正在连接…") : L10n.text("未连接"))
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: 13))
        .foregroundStyle(DuduStyle.muted)
    }

    private func addressesCard(_ computer: Computer, addresses: [ConnectionAddress]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L10n.text("连接地址"))
                .font(.system(size: 12))
                .foregroundStyle(DuduStyle.muted)
                .padding(.leading, 16)
            VStack(spacing: 0) {
                ForEach(addresses.indices, id: \.self) { index in
                    let address = addresses[index]
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(address.kind == .relay ? RelayRoute.name : address.kind == .lan ? L10n.text("内网地址") : L10n.text("公网地址"))
                            Spacer(minLength: 8)
                            if status == .connected, address.kind == .relay ? computer.lastRouteIsRelay : address.url == computer.displayAddress {
                                Text(L10n.text("使用中")).font(.system(size: 12))
                                    .accessibilityIdentifier("computer.connection.in-use")
                            }
                        }
                        Group {
                            if address.kind == .relay {
                                if let id = RelayRoute.hostID(inHost: URLComponents(string: address.url)?.host ?? "") {
                                    let copyWidth: CGFloat = 36
                                    Text(verbatim: id)
                                        .padding(.trailing, copyWidth + 6)
                                        // Keep the copy target without letting it set the text line's height.
                                        .overlay(alignment: .trailing) {
                                            Button {
                                                UIPasteboard.general.string = id
                                                copiedRelayID = id
                                            } label: {
                                                DuduIcon(copiedRelayID == id ? .check : .copy, size: 14)
                                                    .offset(y: -0.5)
                                                    .frame(width: copyWidth, height: 28, alignment: .leading)
                                                    .contentShape(Rectangle())
                                            }
                                            .buttonStyle(.plain)
                                            .accessibilityLabel(L10n.text("复制"))
                                        }
                                }
                            } else {
                                Text(address.url).textSelection(.enabled)
                            }
                        }
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(DuduStyle.muted)
                    }
                    .padding(.top, 14)
                    .padding(.bottom, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(alignment: .top) {
                        if index > 0 { Divider().overlay(DuduStyle.line) }
                    }
                }
            }
            .padding(.horizontal, 16)
            .background(.white, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        }
    }
}
