import AVKit
import Combine
import CoreTransferable
import SwiftUI
import UniformTypeIdentifiers

struct VideoThumbnail: View {
    let image: PreparedPhotoImage?
    var playSize: CGFloat = 44

    init(video: PreparedVideo?, playSize: CGFloat = 44) {
        self.init(image: video?.thumbnail, playSize: playSize)
    }

    init(image: PreparedPhotoImage?, playSize: CGFloat = 44) {
        self.image = image
        self.playSize = playSize
    }

    var body: some View {
        DuduStyle.sheet.overlay {
            if let image {
                Image(uiImage: image.image).resizable().scaledToFill()
            }
        }
        .clipped()
        .overlay {
            Image(systemName: "play.fill")
                .font(.system(size: playSize * 0.38, weight: .regular))
                .foregroundStyle(.white)
                .offset(x: playSize * 0.025)
                .frame(width: playSize, height: playSize)
                .background(.black.opacity(0.45), in: Circle())
                .accessibilityHidden(true)
        }
    }
}

struct ConversationVideoThumbnail: View {
    let attachment: TranscriptAttachment
    let target: DraftTarget?
    let canLoadAttachment: Bool
    var isPending = false
    var markdownSource: String? = nil
    @Environment(\.conversationAccess) private var access
    @State private var poster: PreparedPhotoImage?
    @State private var localVideo: PreparedVideo?
    @State private var loadedKey: ConversationVideoKey?
    @State private var previewing = false
    @Environment(\.scenePhase) private var scenePhase

    private var alignment: Alignment { markdownSource == nil ? .trailing : .leading }
    private var key: ConversationVideoKey? {
        guard let target, let id = attachment.id else { return nil }
        return ConversationVideoKey(target: target, attachmentID: id)
    }
    private var parameters: [String: JSONValue]? {
        guard let id = attachment.id, attachment.seq != nil || id.hasPrefix("queue:") else { return nil }
        var params: [String: JSONValue] = if let markdownSource {
            ["source": .string(markdownSource)]
        } else {
            ["attachmentId": .string(id)]
        }
        if let seq = attachment.seq { params["seq"] = .number(seq) }
        return params
    }
    /// Through Relay (`DuduStore.isTextOnly`) no video and no cover is asked for: a video already on the phone plays as ever, any other is the empty tile with the video glyph, with a restriction toast on tap.
    private var isTextOnly: Bool { access?.isTextOnly == true }
    private var canPlay: Bool {
        key != nil && loadedKey == key && (localVideo != nil || (canLoadAttachment && parameters != nil && !isTextOnly))
    }

    private struct LoadKey: Equatable {
        let video: ConversationVideoKey?
        let parameters: [String: JSONValue]?
        let connected: Bool
        let active: Bool
        let isTextOnly: Bool
    }

    var body: some View {
        Button {
            if isTextOnly && !canPlay {
                TopToast.shared.show(DuduToastMessage(text: L10n.text("Relay 模式下无法传输视频"), kind: .error, duration: .seconds(5), showsClose: false))
            } else { previewing = true }
        } label: {
            ConversationMediaThumbnail(alignment: alignment) {
                if key != nil, loadedKey == key, !isTextOnly || localVideo != nil {
                    VideoThumbnail(image: poster)
                } else if isTextOnly {
                    DuduIcon(.video, size: 28).foregroundStyle(DuduStyle.chatTertiary)
                } else {
                    ThumbnailLoadingRing()
                }
            }
        }
        .buttonStyle(DuduQuietPressStyle())
        .disabled(!isTextOnly && !canPlay)
        .modifier(MessagePendingIndicator(isPending: isPending))
        .accessibilityLabel(attachment.name)
        .frame(maxWidth: .infinity, alignment: alignment)
        .task(id: LoadKey(video: key, parameters: parameters, connected: canLoadAttachment, active: scenePhase == .active, isTextOnly: isTextOnly)) {
            guard scenePhase == .active else { return }
            await loadCover()
        }
        .fullScreenCover(isPresented: $previewing) {
            if let localVideo {
                VideoFullScreenPreview(video: localVideo) { previewing = false }
            } else if let key, let parameters, let access, key.target == access.target {
                VideoFullScreenPreview(
                    name: attachment.name, poster: poster, isCurrent: access.isCurrent,
                    open: { try await access.openVideo(parameters) },
                    download: { try await download(parameters, key: key, access: access) }
                ) { previewing = false }
            }
        }
    }

    @MainActor private func loadCover() async {
        guard let key, loadedKey != key else { return }
        poster = nil
        localVideo = nil
        do {
            if let cached = try? await VideoPreviewStorage.shared.load(key) {
                try Task.checkCancellation()
                localVideo = cached
                poster = cached.thumbnail
            } else {
                guard !isTextOnly else { return }
                guard let access, access.target == key.target, let parameters else { return }
                poster = try await ReadRecovery.read(while: access.isCurrent) {
                    do { return try await access.loadVideoCover(parameters, key) }
                    catch DuduFailure.remote("NOT_FOUND") { return nil }
                    catch DuduFailure.remote("BAD_REQUEST") { return nil }
                }
            }
            try Task.checkCancellation()
            loadedKey = key
        } catch {
            if !Task.isCancelled { DuduLog.networkFailure("video.cover.fail", error: error) }
        }
    }

    @MainActor private func download(
        _ parameters: [String: JSONValue], key: ConversationVideoKey, access: ConversationAccess
    ) async throws -> PreparedVideo {
        if let cached = try? await VideoPreviewStorage.shared.load(key) { return cached }
        let source = try await access.downloadVideo(parameters)
        defer { Task { await VideoPreviewStorage.shared.removeDownload(source) } }
        return try await VideoPreviewStorage.shared.store(source, name: attachment.name, for: key)
    }
}

/// The reference's white full-screen media surface, with system playback, export and sharing.
struct VideoFullScreenPreview: View {
    let name: String
    let poster: PreparedPhotoImage?
    let isCurrent: @MainActor () -> Bool
    let open: (@MainActor () async throws -> URL)?
    let download: @MainActor () async throws -> PreparedVideo
    let onClose: () -> Void
    @State private var player: AVPlayer
    @State private var localVideo: PreparedVideo?
    @State private var exporting = false
    @State private var saveSymbol = "arrow.down.to.line"
    @State private var transfer: Task<Void, Never>?
    @State private var downloadTask: Task<PreparedVideo, Error>?
    @State private var shareItem: PreparedVideo?
    @State private var buffering = true
    @State private var unavailable = false
    @Environment(\.scenePhase) private var scenePhase

    init(video: PreparedVideo, onClose: @escaping () -> Void) {
        self.name = video.url.lastPathComponent
        self.poster = video.thumbnail
        self.isCurrent = { true }
        self.open = nil
        self.download = { video }
        self.onClose = onClose
        _localVideo = State(initialValue: video)
        _player = State(initialValue: AVPlayer())
    }

    init(
        name: String, poster: PreparedPhotoImage?, isCurrent: @escaping @MainActor () -> Bool,
        open: @escaping @MainActor () async throws -> URL,
        download: @escaping @MainActor () async throws -> PreparedVideo, onClose: @escaping () -> Void
    ) {
        self.name = name
        self.poster = poster
        self.isCurrent = isCurrent
        self.open = open
        self.download = download
        self.onClose = onClose
        _player = State(initialValue: AVPlayer())
    }

    var body: some View {
        VStack(spacing: 20) {
            HStack {
                Button(action: onClose) {
                    DuduIcon(.close, size: DuduBarGlyph.size)
                        .frame(width: 44, height: 44).contentShape(Circle())
                }
                .buttonStyle(DuduGlassButtonStyle())
                .accessibilityLabel(L10n.text("关闭"))
                Spacer()
                HStack(spacing: 0) {
                    Button { prepareFile(forSharing: false) } label: {
                        Group {
                            if transfer != nil { DuduLoadingRing(size: 18, color: DuduStyle.ink) }
                            else { Image(systemName: saveSymbol).font(.system(size: 21, weight: .regular)) }
                        }
                        .frame(width: 48, height: 44).contentShape(Rectangle())
                    }
                    .disabled(transfer != nil)
                    .accessibilityLabel(L10n.text("下载"))
                    Button { prepareFile(forSharing: true) } label: {
                        Image(systemName: "ellipsis").font(.system(size: 21, weight: .regular))
                            .frame(width: 48, height: 44).contentShape(Rectangle())
                    }
                    .disabled(transfer != nil)
                    .accessibilityLabel(L10n.text("更多"))
                }
                .buttonStyle(.plain)
                .duduGlass(in: Capsule())
            }
            .foregroundStyle(DuduStyle.ink)
            .padding(.horizontal, 14)
            .padding(.top, 10)
            NativeVideoPlayer(player: player, onBuffering: { buffering = $0 })
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay {
                    if buffering || unavailable {
                        GeometryReader { geometry in
                            ZStack {
                                if let poster {
                                    Image(uiImage: poster.image).resizable().scaledToFit()
                                }
                                if !unavailable {
                                    DuduLoadingRing(size: 36, color: poster == nil ? DuduStyle.ink : .white)
                                }
                            }
                            .frame(width: geometry.size.width, height: geometry.size.height)
                            .allowsHitTesting(false)
                        }
                    }
                }
        }
        .background(.white)
        .preferredColorScheme(.light)
        .fileExporter(
            isPresented: $exporting, item: localVideo.map { VideoExport(url: $0.url) },
            contentTypes: [UTType(filenameExtension: (name as NSString).pathExtension) ?? .movie],
            defaultFilename: name
        ) { result in
            switch result {
            case .success: saveSymbol = "checkmark"
            case .failure: saveSymbol = "exclamationmark"
            }
        }
        .sheet(item: $shareItem) { video in VideoShareSheet(url: video.url) }
        .task(id: scenePhase == .active) {
            guard scenePhase == .active, !unavailable else { return }
            await play()
        }
        .onDisappear {
            transfer?.cancel()
            downloadTask?.cancel()
            player.pause()
            player.replaceCurrentItem(with: nil)
        }
        .onChange(of: scenePhase) { _, phase in if phase != .active { player.pause() } }
    }

    @MainActor private func play() async {
        do {
            try await ReadRecovery.read(while: isCurrent, onRetry: {
                buffering = true
                player.replaceCurrentItem(with: nil)
            }) {
                do {
                    if player.currentItem == nil {
                        let url = try await playbackURL()
                        try Task.checkCancellation()
                        guard isCurrent() else { throw CancellationError() }
                        player.replaceCurrentItem(with: AVPlayerItem(url: url))
                        player.play()
                    }
                    if let item = player.currentItem { try await observePlaybackFailure(item) }
                } catch {
                    try Task.checkCancellation()
                    if error is CancellationError { throw error }
                    DuduLog.networkFailure("video.play.fail", error: error)
                    if let cause = (error as NSError).userInfo[NSUnderlyingErrorKey] as? Error {
                        DuduLog.networkFailure("video.play.cause", error: cause)
                    }
                    let isLocal = (player.currentItem?.asset as? AVURLAsset)?.url.isFileURL == true
                    if !isLocal, canRetryVideoPlayback(error) { throw error }
                    unavailable = true
                    player.replaceCurrentItem(with: nil)
                }
            }
        } catch is CancellationError {
            return
        } catch {
            DuduLog.networkFailure("video.play.fail", error: error)
        }
    }

    @MainActor private func playbackURL() async throws -> URL {
        if let localVideo { return localVideo.url }
        guard let open else { throw DuduFailure.remote("NOT_FOUND") }
        do { return try await open() }
        catch DuduFailure.remote("UNSUPPORTED") { return try await original().url }
    }

    @MainActor private func observePlaybackFailure(_ item: AVPlayerItem) async throws {
        let failedStatus = item.publisher(for: \.status, options: [.initial, .new])
            .compactMap { status -> Error? in
                status == .failed ? item.error ?? DuduFailure.protocolError : nil
            }
        let failedToEnd = NotificationCenter.default.publisher(for: .AVPlayerItemFailedToPlayToEndTime, object: item)
            .map { notice -> Error in
                notice.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error ?? item.error ?? DuduFailure.protocolError
            }
        for await error in failedStatus.merge(with: failedToEnd).values {
            throw error
        }
    }

    @MainActor private func original() async throws -> PreparedVideo {
        if let localVideo { return localVideo }
        if let downloadTask { return try await downloadTask.value }
        let task = Task { try await download() }
        downloadTask = task
        defer { downloadTask = nil }
        let file = try await task.value
        try Task.checkCancellation()
        localVideo = file
        return file
    }

    @MainActor private func prepareFile(forSharing: Bool) {
        if let localVideo {
            if forSharing { shareItem = localVideo }
            else { exporting = true }
            return
        }
        guard transfer == nil else { return }
        transfer = Task {
            defer { transfer = nil }
            do {
                let file = try await original()
                try Task.checkCancellation()
                if forSharing { shareItem = file }
                else { exporting = true }
            } catch {
                if !Task.isCancelled { saveSymbol = "exclamationmark" }
            }
        }
    }
}

private func canRetryVideoPlayback(_ error: Error) -> Bool {
    if let failure = error as? DuduFailure {
        return failure.isConnectionInterruption || failure == .switchedComputer
            || failure == .remote("UPSTREAM_UNAVAILABLE") || failure == .remote("TOO_MANY_REQUESTS")
    }
    let failure = error as NSError
    let causes = [failure, failure.userInfo[NSUnderlyingErrorKey] as? NSError].compactMap { $0 }
    return causes.contains { cause in
        switch cause.domain {
        case NSURLErrorDomain:
            switch URLError.Code(rawValue: cause.code) {
            case .timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost,
                 .cannotFindHost, .dnsLookupFailed, .resourceUnavailable, .badServerResponse:
                return true
            default: return false
            }
        case AVFoundationErrorDomain:
            switch AVError.Code(rawValue: cause.code) {
            case .mediaServicesWereReset, .decoderTemporarilyUnavailable, .operationInterrupted, .serverIncorrectlyConfigured:
                return true
            default: return false
            }
        default:
            return false
        }
    }
}

private struct VideoExport: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(exportedContentType: .mpeg4Movie) { SentTransferredFile($0.url) }
            .exportingCondition { $0.url.pathExtension.lowercased() == "mp4" }
        FileRepresentation(exportedContentType: .quickTimeMovie) { SentTransferredFile($0.url) }
            .exportingCondition { $0.url.pathExtension.lowercased() == "mov" }
        FileRepresentation(exportedContentType: UTType(filenameExtension: "m4v") ?? .mpeg4Movie) { SentTransferredFile($0.url) }
            .exportingCondition { $0.url.pathExtension.lowercased() == "m4v" }
    }
}

private struct NativeVideoPlayer: UIViewControllerRepresentable {
    let player: AVPlayer
    var onBuffering: ((Bool) -> Void)? = nil

    final class Coordinator {
        var display: NSKeyValueObservation?
        var timing: NSKeyValueObservation?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        controller.videoGravity = .resizeAspect
        controller.view.backgroundColor = .white
        if let onBuffering {
            let update = { [weak controller] in
                DispatchQueue.main.async {
                    guard let controller, let player = controller.player else { return }
                    onBuffering(!controller.isReadyForDisplay || player.timeControlStatus == .waitingToPlayAtSpecifiedRate)
                }
            }
            context.coordinator.display = controller.observe(\.isReadyForDisplay, options: [.initial, .new]) { _, _ in update() }
            context.coordinator.timing = player.observe(\.timeControlStatus, options: [.new]) { _, _ in update() }
        }
        return controller
    }
    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {
        if controller.player !== player { controller.player = player }
    }
    static func dismantleUIViewController(_ controller: AVPlayerViewController, coordinator: Coordinator) {
        coordinator.display = nil
        coordinator.timing = nil
        controller.player?.pause()
        controller.player = nil
    }
}

private struct VideoShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
