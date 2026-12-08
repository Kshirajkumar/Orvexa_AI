FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PYTHON_EXTRACTION_BIN=/opt/venv/bin/python \
    PATH="/opt/venv/bin:${PATH}"

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv tesseract-ocr tesseract-ocr-eng \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/services/backend

COPY services/backend/package.json services/backend/package-lock.json ./
RUN npm ci --omit=dev

COPY services/backend/extraction-worker/requirements.txt ./extraction-worker/requirements.txt
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -r extraction-worker/requirements.txt \
    && /opt/venv/bin/python -c "import PIL, pypdfium2, pdfplumber, openpyxl, pytesseract"

COPY packages/extraction-contracts/ /app/packages/extraction-contracts/
COPY services/backend/ ./

EXPOSE 5000
HEALTHCHECK --interval=30s --timeout=8s --start-period=30s --retries=3 CMD node -e "require('http').get('http://127.0.0.1:5000/api/v1/health/ready', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"
CMD ["npm", "start"]
