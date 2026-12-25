import Foundation
import ImageIO
import PhotosUI
import SwiftUI
import UIKit

struct PreparedPhotoAttachment: Identifiable, Sendable {
    let attachment: UploadAttachment
    let compressedBytes: Int
    let thumbnailData: Data?
    let thumbnailImage: PreparedPhotoImage?

    init(
        attachment: UploadAttachment,
        compressedBytes: Int,
        thumbnailData: Data? = nil,
        thumbnailImage: PreparedPhotoImage? = nil
    ) {
        self.attachment = attachment
        self.compressedBytes = compressedBytes
        self.thumbnailData = thumbnailData
        self.thumbnailImage = thumbnailImage
    }

    var id: String { attachment.id }
}

// UIImage is immutable here and prepared before the value reaches SwiftUI.
struct PreparedPhotoImage: @unchecked Sendable {
    let image: UIImage
}

private struct ProcessedThumbnail: Sendable {
    let data: Data
    let image: PreparedPhotoImage
}

struct PhotoAttachmentLoad: Sendable {
    let photos: [PreparedPhotoAttachment]
    let rejectedCount: Int
    let totalBytes: Int
}

enum PhotoAttachments {
    /// Nine photos in one message (owner, 2026-11-17). Their size is not limited: a photo is made small by being prepared (2,048 pixels, JPEG at 0.82), and nothing is refused for its bytes.
    /// (The 3 photos, 10 MB each and 20 MB in all that stood here came with the first commit; they were never asked for.)
    static let maximumPhotoCount = 9

    static func loadFullSizePreview(fromBase64 base64: String) async -> PreparedPhotoImage? {
        let decodeTask = Task.detached(priority: .utility) { () -> PreparedPhotoImage? in
            guard !Task.isCancelled else { return nil }
            guard
                let data = Data(base64Encoded: base64),
                !Task.isCancelled,
                let source = CGImageSourceCreateWithData(data as CFData, nil),
                !Task.isCancelled
            else {
                return nil
            }

            guard !Task.isCancelled else { return nil }
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 2_048,
                kCGImageSourceShouldCacheImmediately: true,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
                return nil
            }
            guard !Task.isCancelled else { return nil }
            return PreparedPhotoImage(image: UIImage(cgImage: image))
        }

        return await withTaskCancellationHandler {
            await decodeTask.value
        } onCancel: {
            decodeTask.cancel()
        }
    }

    @MainActor
    static func load(
        _ items: [PhotosPickerItem],
        existingCount: Int = 0,
        existingBytes: Int = 0
    ) async -> PhotoAttachmentLoad {
        var photos: [PreparedPhotoAttachment] = []
        var totalBytes = max(0, existingBytes)
        let availableCount = max(0, maximumPhotoCount - existingCount)
        var rejectedCount = max(0, items.count - availableCount)

        for item in items.prefix(availableCount) {
            guard let sourceData = try? await item.loadTransferable(type: Data.self),
                  let photo = await prepare(sourceData, id: UUID().uuidString) else {
                rejectedCount += 1
                continue
            }
            totalBytes += photo.compressedBytes
            photos.append(photo)
        }

        return PhotoAttachmentLoad(photos: photos, rejectedCount: rejectedCount, totalBytes: totalBytes)
    }

    @MainActor
    static func load(
        _ data: Data,
        name: String,
        existingCount: Int = 0,
        existingBytes: Int = 0
    ) async -> PhotoAttachmentLoad {
        let totalBytes = max(0, existingBytes)
        guard existingCount < maximumPhotoCount else {
            return PhotoAttachmentLoad(photos: [], rejectedCount: 1, totalBytes: totalBytes)
        }

        let sourceName = URL(fileURLWithPath: name).deletingPathExtension().lastPathComponent
        let safeStem = String(sourceName
            .replacingOccurrences(of: #"[^A-Za-z0-9_-]"#, with: "_", options: .regularExpression)
            .prefix(48))
        guard let photo = await prepare(data, id: UUID().uuidString, stem: safeStem.isEmpty ? "photo" : safeStem) else {
            return PhotoAttachmentLoad(photos: [], rejectedCount: 1, totalBytes: totalBytes)
        }
        return PhotoAttachmentLoad(
            photos: [photo],
            rejectedCount: 0,
            totalBytes: totalBytes + photo.compressedBytes
        )
    }

    @concurrent
    static func prepare(
        _ data: Data, id: String, stem: String = "photo",
        onThumbnail: (@MainActor @Sendable (PreparedPhotoImage) -> Void)? = nil
    ) async -> PreparedPhotoAttachment? {
        guard !Task.isCancelled, !data.isEmpty,
              let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let preview = makePreviewThumbnail(from: source)
        if let preview, !Task.isCancelled { await onThumbnail?(preview.image) }

        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 2_048,
        ]
        guard !Task.isCancelled,
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              !Task.isCancelled, let jpeg = UIImage(cgImage: image).jpegData(compressionQuality: 0.82),
              !Task.isCancelled else {
            return nil
        }
        let upload = UploadAttachment(
            id: id, name: "\(stem)-\(id.prefix(8)).jpg", mimeType: "image/jpeg",
            dataBase64: jpeg.base64EncodedString()
        )
        return PreparedPhotoAttachment(
            attachment: upload,
            compressedBytes: jpeg.count,
            thumbnailData: preview?.data,
            thumbnailImage: preview?.image
        )
    }

    private static func makePreviewThumbnail(from source: CGImageSource) -> ProcessedThumbnail? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 260,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return nil
        }
        let thumbnail = UIImage(cgImage: image)
        guard let data = thumbnail.jpegData(compressionQuality: 0.65) else { return nil }
        return ProcessedThumbnail(
            data: data,
            image: PreparedPhotoImage(image: thumbnail)
        )
    }
}
