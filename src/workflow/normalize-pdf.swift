import Foundation
import PDFKit
import Vision

guard CommandLine.arguments.count == 2,
      let document = PDFDocument(url: URL(fileURLWithPath: CommandLine.arguments[1])) else {
    throw NSError(domain: "PiMemoryWiki", code: 1)
}
for index in 0..<document.pageCount {
    guard let page = document.page(at: index) else {
        throw NSError(domain: "PiMemoryWiki", code: 2)
    }
    print("Page \(index + 1)")
    if let text = page.string, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        print(text)
        continue
    }
    let thumbnail = page.thumbnail(of: CGSize(width: 1800, height: 2400), for: .mediaBox)
    var bounds = CGRect(origin: .zero, size: thumbnail.size)
    guard let image = thumbnail.cgImage(forProposedRect: &bounds, context: nil, hints: nil) else {
        throw NSError(domain: "PiMemoryWiki", code: 3)
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    try VNImageRequestHandler(cgImage: image).perform([request])
    let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    guard !text.isEmpty else { throw NSError(domain: "PiMemoryWiki", code: 4) }
    print(text)
}
