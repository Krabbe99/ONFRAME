/* =========================================================================
 * ONFRAME.Krabbe — Auto-Publish Feedback + Smart Anti-Spam Moderation
 * Dán toàn bộ file này vào: Google Sheets -> Tiện ích mở rộng -> Apps Script
 * Sau đó bấm: Triển khai (Deploy) -> Triển khai mới (New deployment)
 *   - Loại (Type): Ứng dụng web (Web app)
 *   - Thực thi với tư cách (Execute as): Tôi (Me)
 *   - Ai có quyền truy cập (Who has access): Bất kỳ ai (Anyone)
 * Copy URL dạng https://script.google.com/macros/s/.../exec gửi lại để gắn vào web!
 * ========================================================================= */

const REVIEW_SHEET = "DanhGia";
const TZ = "Asia/Ho_Chi_Minh";
const SEND_EMAIL_ALERT = true;      // Gửi Gmail báo cho bạn mỗi khi có feedback mới
const HOLD_LOW_STAR_AT_OR_BELOW = 2; // 1–2 sao tự vào "Chờ duyệt" để kiểm tra tránh phá uy tín

const URL_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|vn|io|co|xyz|shop|vip|top|site|club|click|online|info|link|me)\b|t\.me\/|bit\.ly|tinyurl|zalo\.me)/i;
const PHONE_RE = /(?:\+84|0)[35789]\d[\s.\-]?\d{3}[\s.\-]?\d{3,4}/;
const SPAM_RE = /\b(ca\s*cuoc|tai\s*xiu|nha\s*cai|no\s*hu|ban\s*ca|so\s*de|lo\s*de|vay\s*tien|cho\s*vay|tuyen\s*ctv|cong\s*tac\s*vien|kiem\s*tien\s*online|keo\s*nha\s*cai|link\s*bio|ib\s*nhan\s*qua|lua\s*dao|dit|du\s*ma|lon|cac|buoi|dmm|dm|vcl|vkl|oc\s*cho)\b/i;

function foldVi(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function safeCell(str) {
  const s = String(str || "").replace(/\r\n/g, "\n").trim();
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function cleanIg(str) {
  return String(str || "")
    .trim()
    .replace(/^https?:\/\/(www\.)?instagram\.com\//i, "")
    .replace(/^@/, "")
    .replace(/[\/?].*$/, "")
    .replace(/[^A-Za-z0-9._]/g, "")
    .slice(0, 30);
}

function detectModeration(name, ig, stars, text) {
  const reasons = [];
  const combined = name + " " + text;
  const folded = foldVi(combined);
  const letters = (text.match(/[A-Za-zÀ-ỹ]/g) || []).length;

  if (stars <= HOLD_LOW_STAR_AT_OR_BELOW) reasons.push("Đánh giá " + stars + " sao (cần xác minh)");
  if (URL_RE.test(combined)) reasons.push("Chứa liên kết/domain");
  if (PHONE_RE.test(combined)) reasons.push("Chứa số điện thoại");
  if (SPAM_RE.test(folded)) reasons.push("Chứa từ khóa nhạy cảm/quảng cáo");
  if (text.length < 8 || letters < 4) reasons.push("Nội dung quá ngắn");
  if (/(.)\1{4,}/u.test(text)) reasons.push("Ký tự lặp spam");
  if (/^(test|testing|abc|asdf|qwer|123|ok|hi|hello|alo|haha|hehe)[\s!.?]*$/i.test(folded.trim())) {
    reasons.push("Nội dung thử/không có nghĩa");
  }
  if (text.length >= 15) {
    const upper = (text.match(/[A-ZÀ-Ỹ]/g) || []).length;
    if (letters > 0 && upper / letters > 0.72) reasons.push("Viết hoa bất thường");
  }

  return {
    status: reasons.length ? "Chờ duyệt" : "Hiển thị",
    reasons: reasons
  };
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return jsonOut({ ok: true, service: "ONFRAME Feedback API" });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (_) {
    return jsonOut({ ok: false, error: "Hệ thống đang bận, bạn thử gửi lại sau vài giây nhé." });
  }

  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    const data = JSON.parse(raw);

    // 1. Bẫy bot ẩn (honeypot) & gửi quá nhanh (< 2 giây) -> trả giả thành công, không ghi rác vào Sheet
    const hp = String(data.hp || "").trim();
    const elapsedMs = Number(data.elapsedMs || 0);
    if (hp || (elapsedMs > 0 && elapsedMs < 2000)) {
      return jsonOut({
        ok: true,
        status: "pending",
        message: "Cảm ơn bạn! Đánh giá của bạn đã được ghi nhận và đang chờ duyệt."
      });
    }

    const name = String(data.name || "").trim().slice(0, 60);
    const ig = cleanIg(data.ig || "");
    const stars = Math.min(5, Math.max(1, parseInt(data.stars, 10) || 5));
    const text = String(data.text || "").trim().slice(0, 600);

    if (!name || !text) {
      return jsonOut({ ok: false, error: "Vui lòng điền tên và cảm nhận của bạn." });
    }

    // 2. Chống spam lặp nội dung & giới hạn tần suất (CacheService)
    const cache = CacheService.getScriptCache();
    const dupKey = "rv_dup_" + Utilities.base64EncodeWebSafe(
      Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, foldVi(text).replace(/\s+/g, " "))
    ).slice(0, 32);
    if (cache.get(dupKey)) {
      return jsonOut({
        ok: true,
        status: "pending",
        message: "Cảm ơn bạn! Đánh giá của bạn đã được ghi nhận."
      });
    }
    cache.put(dupKey, "1", 21600); // 6 giờ

    const burstCount = Number(cache.get("rv_burst") || 0) + 1;
    cache.put("rv_burst", String(burstCount), 600); // 10 phút

    const mod = detectModeration(name, ig, stars, text);
    if (burstCount > 8 && mod.status === "Hiển thị") {
      mod.status = "Chờ duyệt";
      mod.reasons.push("Nhiều lượt gửi liên tiếp trong 10 phút");
    }

    // 3. Ghi trực tiếp vào tab DanhGia trên Google Sheets
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(REVIEW_SHEET);
    if (!sheet) {
      return jsonOut({ ok: false, error: "Không tìm thấy tab " + REVIEW_SHEET });
    }

    // Đảm bảo tiêu đề các cột E, F, G, H rõ ràng (giữ nguyên A–D hiện có)
    const headers = sheet.getRange(1, 1, 1, 8).getValues()[0];
    if (!String(headers[4] || "").trim()) sheet.getRange(1, 5).setValue("Instagram");
    if (!String(headers[5] || "").trim() || String(headers[5]).indexOf("Thêm đánh giá") !== -1) {
      sheet.getRange(1, 6).setValue("Trạng thái");
    }
    if (!String(headers[6] || "").trim()) sheet.getRange(1, 7).setValue("Ngày gửi");
    if (!String(headers[7] || "").trim()) sheet.getRange(1, 8).setValue("Ghi chú lọc");

    const nowStr = Utilities.formatDate(new Date(), TZ, "dd/MM/yyyy");
    const rowValues = [
      safeCell(name),
      String(stars),
      safeCell(text),
      "",
      safeCell(ig),
      mod.status,
      nowStr,
      mod.reasons.join("; ")
    ];

    const nextRow = Math.max(2, sheet.getLastRow() + 1);
    const rng = sheet.getRange(nextRow, 1, 1, rowValues.length);
    rng.setNumberFormat("@");
    rng.setValues([rowValues]);

    // 4. Gửi Gmail thông báo ngay cho chủ trang để hậu kiểm hoặc duyệt
    if (SEND_EMAIL_ALERT) {
      try {
        const ownerEmail = Session.getEffectiveUser().getEmail();
        if (ownerEmail) {
          const isLive = mod.status === "Hiển thị";
          const subject = isLive
            ? `[ONFRAME] ⭐ Feedback mới đã HIỂN THỊ (${stars}/5) – ${name}`
            : `[ONFRAME] ⚠️ Feedback CHỜ DUYỆT (${stars}/5) – ${name}`;
          const body = [
            isLive
              ? "Feedback sạch đã được TỰ ĐỘNG HIỂN THỊ trên web ONFRAME."
              : "Feedback bị bộ lọc giữ lại ở trạng thái CHỜ DUYỆT (chưa hiện công khai).",
            "",
            "• Tên khách: " + name,
            "• Instagram: " + (ig ? "@" + ig : "(không ghi)"),
            "• Số sao: " + stars + "/5",
            "• Nội dung: " + text,
            "• Ngày gửi: " + nowStr,
            mod.reasons.length ? "• Lý do giữ lại: " + mod.reasons.join(", ") : "",
            "",
            isLive
              ? "Nếu muốn ẩn đánh giá này, mở Sheet và đổi cột Trạng thái (cột F) thành 'Ẩn':"
              : "Nếu muốn cho hiện lên web, mở Sheet và đổi cột Trạng thái (cột F) thành 'Hiển thị':",
            ss.getUrl()
          ].filter(function(x) { return x !== null; }).join("\n");
          MailApp.sendEmail(ownerEmail, subject, body);
        }
      } catch (_) {}
    }

    return jsonOut({
      ok: true,
      status: mod.status === "Hiển thị" ? "published" : "pending",
      date: nowStr,
      message: mod.status === "Hiển thị"
        ? "Cảm ơn bạn! Đánh giá của bạn đã được đăng lên trang ✨"
        : "Cảm ơn bạn đã chia sẻ! Đánh giá của bạn đã được ghi nhận và đang chờ ONFRAME duyệt hiển thị."
    });
  } catch (err) {
    return jsonOut({ ok: false, error: "Không thể gửi lúc này: " + err.message });
  } finally {
    lock.releaseLock();
  }
}
