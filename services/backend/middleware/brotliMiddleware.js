const zlib = require('node:zlib');

const DEFAULT_THRESHOLD_BYTES = 1024;
const COMPRESSIBLE_CONTENT_TYPE = /(?:text\/|application\/(?:json|javascript|xml|ld\+json)|image\/svg\+xml)/i;

function acceptsBrotli(req) {
  const header = req.headers?.['accept-encoding'];
  if (!header) return false;
  return String(header)
    .split(',')
    .some((part) => {
      const [encoding, ...params] = part.trim().toLowerCase().split(';');
      if (encoding.trim() !== 'br') return false;
      const qParam = params.find((p) => p.trim().startsWith('q='));
      if (!qParam) return true;
      const q = Number.parseFloat(qParam.split('=')[1]);
      return !Number.isNaN(q) && q > 0;
    });
}

function isCompressible(contentType) {
  return Boolean(contentType) && COMPRESSIBLE_CONTENT_TYPE.test(String(contentType));
}

function createBrotliMiddleware({ threshold = DEFAULT_THRESHOLD_BYTES, quality = 4 } = {}) {
  return function brotliMiddleware(req, res, next) {
    if (process.env.DISABLE_COMPRESSION === 'true' || req.method === 'HEAD' || !acceptsBrotli(req)) {
      return next();
    }

    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);

    function trySendBrotli(rawBuffer, contentType) {
      if (res.headersSent || res.getHeader('Content-Encoding')) return false;
      if (rawBuffer.length < threshold) return false;
      if (!isCompressible(contentType || res.getHeader('Content-Type'))) return false;

      const compressed = zlib.brotliCompressSync(rawBuffer, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: rawBuffer.length,
        },
      });

      if (compressed.length >= rawBuffer.length) return false;

      res.setHeader('Content-Encoding', 'br');
      res.vary('Accept-Encoding');
      if (contentType && !res.getHeader('Content-Type')) {
        res.setHeader('Content-Type', contentType);
      }
      res.setHeader('Content-Length', String(compressed.length));
      res.end(compressed);
      return true;
    }

    res.json = function brotliJson(body) {
      const payload = Buffer.from(JSON.stringify(body), 'utf8');
      if (trySendBrotli(payload, 'application/json; charset=utf-8')) {
        return res;
      }
      return originalJson(body);
    };

    res.send = function brotliSend(body) {
      if (Buffer.isBuffer(body)) {
        if (trySendBrotli(body, res.getHeader('Content-Type'))) return res;
      } else if (typeof body === 'string') {
        const payload = Buffer.from(body, 'utf8');
        const contentType = res.getHeader('Content-Type') || 'text/html; charset=utf-8';
        if (trySendBrotli(payload, contentType)) return res;
      }
      return originalSend(body);
    };

    return next();
  };
}

module.exports = { createBrotliMiddleware, acceptsBrotli, isCompressible };
