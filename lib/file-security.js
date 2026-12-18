'use strict';

const ALLOWED_SAFE_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

/**
 * Detect actual binary format using file magic bytes only (never trusts client Content-Type).
 * Explicitly excludes SVG, HTML, XML, ZIP, and executables to prevent Stored XSS.
 */
function detectAllowedFileType(buffer, { allowPdf = true, allowImages = true } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;

  // PDF: %PDF-
  if (
    allowPdf
    && buffer.length >= 5
    && buffer[0] === 0x25
    && buffer[1] === 0x50
    && buffer[2] === 0x44
    && buffer[3] === 0x46
    && buffer[4] === 0x2D
  ) {
    return { mime: 'application/pdf', ext: 'pdf' };
  }

  if (allowImages) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer.length >= 8
      && buffer[0] === 0x89
      && buffer[1] === 0x50
      && buffer[2] === 0x4E
      && buffer[3] === 0x47
      && buffer[4] === 0x0D
      && buffer[5] === 0x0A
      && buffer[6] === 0x1A
      && buffer[7] === 0x0A
    ) {
      return { mime: 'image/png', ext: 'png' };
    }

    // JPEG: FF D8 FF
    if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
      return { mime: 'image/jpeg', ext: 'jpg' };
    }

    // WEBP: RIFF....WEBP
    if (
      buffer.length >= 12
      && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
      && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return { mime: 'image/webp', ext: 'webp' };
    }
  }

  return null;
}

/**
 * Strip path traversal, quotes, control characters, and enforce canonical extension.
 */
function sanitizeUploadFilename(rawName, ext = 'bin') {
  const base = String(rawName || 'file')
    .replace(/\\/g, '/')
    .split('/')
    .pop() || 'file';
  const cleaned = base
    .replace(/\.[a-z0-9]{1,8}$/i, '')
    .replace(/[^a-z0-9._-]+/gi, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80) || 'file';
  const safeExt = String(ext || 'bin').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
  return `${cleaned}.${safeExt}`;
}

/**
 * Decode and strictly validate a base64-encoded (or data-URI-wrapped) file upload.
 */
function decodeAndValidateUpload({
  base64Input,
  fileName = 'file',
  maxBytes = 5 * 1024 * 1024,
  allowPdf = true,
  allowImages = true,
} = {}) {
  let raw = String(base64Input || '').trim();
  if (!raw) throw new Error('File data is required.');
  const dataUriMatch = raw.match(/^data:([^;]+);base64,(.+)$/i);
  if (dataUriMatch) {
    raw = dataUriMatch[2].trim();
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(raw)) {
    throw new Error('Invalid base64 file encoding.');
  }
  const buffer = Buffer.from(raw, 'base64');
  if (!buffer.length) {
    throw new Error('Uploaded file is empty.');
  }
  if (buffer.length > maxBytes) {
    const mb = (maxBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '');
    throw new Error(`File exceeds ${mb}MB size limit.`);
  }
  const detected = detectAllowedFileType(buffer, { allowPdf, allowImages });
  if (!detected) {
    const allowedText = allowPdf && allowImages
      ? 'PDF, PNG, JPEG, or WEBP'
      : (allowImages ? 'PNG, JPEG, or WEBP image' : 'PDF');
    throw new Error(`Invalid or unsupported file signature. Only genuine ${allowedText} files are allowed.`);
  }
  return {
    buffer,
    mime: detected.mime,
    ext: detected.ext,
    safeFileName: sanitizeUploadFilename(fileName, detected.ext),
  };
}

/**
 * Build hardened HTTP headers for serving uploaded binary files safely.
 * Any unrecognized or legacy unsafe MIME/content (e.g. HTML/SVG) is forced to
 * application/octet-stream + attachment so browsers never execute scripts.
 */
function buildSafeDownloadHeaders({
  buffer,
  storedMime = '',
  fileName = 'download',
  cacheControl = 'private, no-store',
  forceAttachment = false,
} = {}) {
  const detected = detectAllowedFileType(buffer, { allowPdf: true, allowImages: true });
  const normalizedStored = String(storedMime || '').trim().toLowerCase().split(';')[0];
  const isSafe = Boolean(detected && ALLOWED_SAFE_MIMES.has(detected.mime))
    && (!normalizedStored || ALLOWED_SAFE_MIMES.has(normalizedStored));

  const contentType = isSafe ? detected.mime : 'application/octet-stream';
  const ext = isSafe ? detected.ext : 'bin';
  const safeName = sanitizeUploadFilename(fileName, ext);
  const dispositionType = (!isSafe || forceAttachment) ? 'attachment' : 'inline';

  return {
    'content-type': contentType,
    'content-disposition': `${dispositionType}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    'content-length': Buffer.isBuffer(buffer) ? buffer.length : 0,
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "sandbox; default-src 'none'",
  };
}

module.exports = {
  ALLOWED_SAFE_MIMES,
  detectAllowedFileType,
  sanitizeUploadFilename,
  decodeAndValidateUpload,
  buildSafeDownloadHeaders,
};
