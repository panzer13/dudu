import Foundation
import Observation
import PhotosUI
import SwiftUI

struct ComposerPhoto: Identifiable {
    let id: String
    var prepared: PreparedPhotoAttachment?
    var thumbnail: PreparedPhotoImage?
    fileprivate var read: (@Sendable () async -> Data?)?
    fileprivate(set) var task: Task<Void, Never>?
}

@MainActor @Observable final class ComposerPhotos {
    private(set) var items: [ComposerPhoto]
    var notice: String?

    init(prepared: [PreparedPhotoAttachment] = []) {
        items = prepared.map { ComposerPhoto(id: $0.id, prepared: $0) }
    }

    isolated deinit {
        for item in items { item.task?.cancel() }
    }

    var remainingCount: Int { PhotoAttachments.maximumPhotoCount - items.count }
    var isPreparing: Bool { items.contains { $0.prepared == nil } }

    var attachments: [UploadAttachment]? {
        guard !isPreparing else { return nil }
        return items.compactMap { $0.prepared?.attachment }
    }

    func append(_ selection: [PhotosPickerItem]) {
        DuduLog.record("photos.select", counts: ["attachmentCount": selection.count])
        for item in selection {
            enqueue { try? await item.loadTransferable(type: Data.self) }
        }
    }

    func enqueue(_ read: @escaping @Sendable () async -> Data?) {
        guard remainingCount > 0 else {
            notice = L10n.text("部分照片未添加")
            return
        }
        items.append(ComposerPhoto(id: UUID().uuidString, read: read))
        startNext()
    }

    func remove(id: String) {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        let removed = items.remove(at: index)
        removed.task?.cancel()
        DuduLog.record("photos.remove", requestId: id, state: removed.prepared == nil ? "cancelled" : "ready")
        startNext()
    }

    func reset() {
        for item in items { item.task?.cancel() }
        items.removeAll()
        notice = nil
    }

    func didSend(_ attachments: [UploadAttachment]) {
        let sentIDs = Set(attachments.map(\.id))
        items.removeAll { sentIDs.contains($0.id) }
    }

    private func startNext() {
        guard items.filter({ $0.task != nil }).count < 2,
              let index = items.firstIndex(where: { $0.read != nil }),
              let read = items[index].read else { return }
        let id = items[index].id
        items[index].read = nil
        items[index].task = Task { [weak self] in
            guard !Task.isCancelled else { return }
            let started = ProcessInfo.processInfo.systemUptime
            let data = await read()
            guard !Task.isCancelled else { return }
            let loaded = ProcessInfo.processInfo.systemUptime
            DuduLog.record("photos.read", requestId: id, elapsedMs: (loaded - started) * 1_000,
                           counts: ["payloadBytes": data?.count ?? 0], state: data == nil ? "failed" : "ready")
            var photo: PreparedPhotoAttachment?
            if let data {
                photo = await PhotoAttachments.prepare(data, id: id) { [weak self] thumbnail in
                    guard !Task.isCancelled, let self, let index = self.items.firstIndex(where: { $0.id == id }) else { return }
                    self.items[index].thumbnail = thumbnail
                    DuduLog.record("photos.thumbnail", requestId: id, elapsedMs: (ProcessInfo.processInfo.systemUptime - loaded) * 1_000)
                }
            }
            guard !Task.isCancelled, let self, let index = self.items.firstIndex(where: { $0.id == id }) else { return }
            DuduLog.record("photos.prepare", requestId: id, elapsedMs: (ProcessInfo.processInfo.systemUptime - loaded) * 1_000,
                           counts: ["payloadBytes": photo?.compressedBytes ?? 0], state: photo == nil ? "failed" : "ready")
            if let photo {
                self.items[index] = ComposerPhoto(id: id, prepared: photo)
            } else {
                self.items.remove(at: index)
                self.notice = L10n.text("部分照片未添加")
            }
            self.startNext()
        }
    }
}
