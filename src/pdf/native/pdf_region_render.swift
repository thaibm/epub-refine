import AppKit
import Foundation
import PDFKit

// Chụp các vùng chữ nhật của trang PDF ra PNG (giữ nguyên nét vẽ vector và nhãn chữ).
// Dùng: pdf-region-render <file.pdf> <jobs.json>
// Toạ độ theo trang đã xoay, đơn vị point, gốc dưới-trái.

struct Job: Codable {
    let page: Int
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let out: String
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

let args = CommandLine.arguments
guard args.count == 3 else { fail("Thiếu tham số") }
guard let doc = PDFDocument(url: URL(fileURLWithPath: args[1])) else { fail("Không mở được PDF") }
guard let data = FileManager.default.contents(atPath: args[2]),
      let jobs = try? JSONDecoder().decode([Job].self, from: data) else { fail("Không đọc được danh sách vùng") }

let targetScale = 3.0
let maxPixels = 1600.0

for job in jobs {
    guard let page = doc.page(at: job.page - 1) else { fail("Không có trang \(job.page)") }
    let scale = min(targetScale, maxPixels / max(job.w, job.h))
    let width = Int((job.w * scale).rounded(.up))
    let height = Int((job.h * scale).rounded(.up))
    guard width > 0, height > 0,
          let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { fail("Không tạo được ảnh") }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    ctx.scaleBy(x: scale, y: scale)
    ctx.translateBy(x: -job.x, y: -job.y)
    page.draw(with: .cropBox, to: ctx)
    guard let image = ctx.makeImage(),
          let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
        fail("Không ghi được ảnh")
    }
    do { try png.write(to: URL(fileURLWithPath: job.out)) } catch { fail("Không ghi được \(job.out)") }
}
