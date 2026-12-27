# Stage 1: Build memory-safe Rust core wheel (orvexa_core_rs)
FROM rust:1.88-bookworm AS rust-builder
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv python3-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY services/backend/extraction-worker/orvexa_core_rs ./orvexa_core_rs
RUN python3 -m venv /opt/build-venv \
    && /opt/build-venv/bin/pip install --no-cache-dir maturin \
    && cd orvexa_core_rs \
    && cargo test --locked --lib \
    && /opt/build-venv/bin/maturin build --release --interpreter python3 --out /wheels

# Stage 2: Production Node.js + Python PaddleOCR Runtime (no Rust compiler, no Tesseract)
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PYTHON_EXTRACTION_BIN=/opt/venv/bin/python \
    EXTRACTION_WARM_DAEMON=true \
    PADDLE_PDX_CACHE_HOME=/opt/orvexa-paddle-models \
    ORVEXA_OCR_ENABLED=false \
    PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True \
    PATH="/opt/venv/bin:${PATH}"

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv libgomp1 libglib2.0-0 libgl1 clamav \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/services/backend

COPY services/backend/package.json services/backend/package-lock.json ./
RUN npm ci --omit=dev

COPY services/backend/extraction-worker/requirements.txt ./extraction-worker/requirements.txt
COPY --from=rust-builder /wheels/*.whl /tmp/wheels/
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -r extraction-worker/requirements.txt \
    && /opt/venv/bin/pip install --no-cache-dir /tmp/wheels/*.whl \
    && rm -rf /tmp/wheels \
    && mkdir -p /opt/orvexa-paddle-models \
    && /opt/venv/bin/python -c "import PIL, pypdfium2, pdfplumber, openpyxl, paddle, paddleocr, paddlex, docx, orvexa_core_rs; from paddleocr import PaddleOCR; PaddleOCR(lang='en', use_doc_orientation_classify=True, use_doc_unwarping=True, use_textline_orientation=True)"

COPY packages/extraction-contracts/ /app/packages/extraction-contracts/
COPY services/backend/ ./

ENV ORVEXA_REQUIRE_MALWARE_SCAN=true
ENV ORVEXA_CLAMAV_BIN=/usr/bin/clamscan

RUN chown -R 10001:10001 /app /opt/orvexa-paddle-models
USER 10001

EXPOSE 5000
HEALTHCHECK --interval=30s --timeout=8s --start-period=45s --retries=3 CMD node -e "require('http').get('http://127.0.0.1:' + (process.env.PORT || 5000) + '/api/v1/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"
CMD sh -c "freshclam --daemon --config-file=/etc/clamav/freshclam.conf >/dev/null 2>&1 || true; clamd --foreground=true >/dev/null 2>&1 & exec npm start"
