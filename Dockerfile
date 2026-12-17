FROM node:22-slim AS shooter
WORKDIR /shooter
COPY shooter/package.json .
RUN npm install --omit=dev

FROM python:3.12-slim
COPY --from=shooter /usr/local/bin/node /usr/local/bin/node

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .
COPY --from=shooter /shooter/node_modules ./shooter/node_modules

EXPOSE 8080

CMD ["python3", "main.py"]
