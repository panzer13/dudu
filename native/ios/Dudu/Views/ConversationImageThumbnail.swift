import SwiftUI

struct ConversationImageThumbnail: View {
    let attachment: TranscriptAttachment
    let target: DraftTarget?
    let canLoadAttachment: Bool
    let identifier: String
    let loadImage: (TranscriptAttachment, DraftTarget, Bool) async -> PreparedPhotoImage?
    var alignment: Alignment = .trailing
    var isPending = false
    /// A picture in an @ message takes the bubble's width and corner shape.
    var tileShape: UnevenRoundedRectangle? = nil

    @Environment(\.conversationAccess) private var access
    @State private var image: PreparedPhotoImage?
    @State private var isPreviewPresented = false
    @State private var loadedKey: ConversationImageKey?
    @State private var isLoading = false
    @State private var loadingID: UUID?

    private struct LoadKey: Equatable {
        let image: ConversationImageKey?
        let isReady: Bool
        let allowsImages: Bool
    }

    private var waitsForSourceSequence: Bool { attachment.kind == "markdown" && attachment.seq == nil }

    /// A connection without image access can still show an image already on the phone.
    private var allowsImages: Bool { access?.allowsImages != false }

    private var imageKey: ConversationImageKey? {
        guard !waitsForSourceSequence, let target else { return nil }
        return ConversationImageKey(target: target, attachment: attachment)
    }

    private var showsLoading: Bool {
        guard allowsImages else { return false }
        return waitsForSourceSequence || isLoading || (canLoadAttachment && loadedKey != imageKey)
    }

    var body: some View {
        Button {
            if image != nil && loadedKey == imageKey { isPreviewPresented = true }
            else if !allowsImages {
                TopToast.shared.show(DuduToastMessage(text: L10n.text("Relay 模式下无法传输图片"), kind: .error, duration: .seconds(5), showsClose: false))
            }
            else { Task { await load() } }
        } label: {
            ConversationMediaThumbnail(alignment: alignment, tileShape: tileShape) {
                if let image, loadedKey == imageKey {
                    Image(uiImage: image.image).resizable().scaledToFill()
                } else if showsLoading {
                    ThumbnailLoadingRing()
                } else {
                    DuduIcon(.image, size: 28).foregroundStyle(DuduStyle.chatTertiary)
                }
            }
        }
        .buttonStyle(DuduQuietPressStyle())
        .disabled(showsLoading || (image == nil && allowsImages && !canLoadAttachment))
        .modifier(MessagePendingIndicator(isPending: isPending))
        .frame(maxWidth: .infinity, alignment: alignment)
        .accessibilityLabel(attachment.name)
        .accessibilityIdentifier(identifier)
        .task(id: LoadKey(image: imageKey, isReady: canLoadAttachment, allowsImages: allowsImages)) {
            if loadedKey != imageKey {
                image = nil
                loadedKey = imageKey
            }
            await load()
        }
        .fullScreenCover(isPresented: $isPreviewPresented) {
            PhotoAttachmentFullScreenPreview(
                thumbnailImage: image?.image,
                onClose: { isPreviewPresented = false },
                loadImage: {
                    guard let target else { return nil }
                    return await loadImage(attachment, target, true)
                }
            )
        }
    }

    @MainActor private func load() async {
        guard !waitsForSourceSequence, image == nil, let target else { return }
        let identifier = UUID()
        let key = imageKey
        loadingID = identifier
        isLoading = true
        defer {
            if loadingID == identifier {
                isLoading = false
                loadingID = nil
            }
        }
        let prepared = await loadImage(attachment, target, false)
        guard !Task.isCancelled, loadingID == identifier, key == imageKey else { return }
        image = prepared
    }
}

/// The shared loading ring in the attachment tile's existing 20-point slot.
struct ThumbnailLoadingRing: View {
    var body: some View {
        DuduLoadingRing(size: 24, color: DuduStyle.ink)
            .frame(width: 20, height: 20)
    }
}

/// A fixed frame keeps a history row at the same height when its media loads.
struct ConversationMediaThumbnail<Media: View>: View {
    let alignment: Alignment
    var tileShape: UnevenRoundedRectangle? = nil
    @ViewBuilder var media: () -> Media

    var body: some View {
        let thumbnail = DuduStyle.sheet
            .aspectRatio(tileShape == nil ? 0.7 : 0.8, contentMode: .fit)
            .overlay(content: media)
        if let tileShape {
            thumbnail
                .frame(maxWidth: .infinity)
                .clipShape(tileShape)
                .contentShape(tileShape)
        } else {
            let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
            thumbnail
                .containerRelativeFrame(.horizontal, alignment: alignment) { width, _ in min(width * 0.385, 175) }
                .clipShape(shape)
                .contentShape(shape)
        }
    }
}
