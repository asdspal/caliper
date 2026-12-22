FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8080

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY vendor/reposhard/pyproject.toml vendor/reposhard/pyproject.toml
COPY vendor/reposhard/src vendor/reposhard/src
COPY vendor/reposhard/shards vendor/reposhard/shards
RUN pip install --no-cache-dir --no-deps ./vendor/reposhard

COPY vendor/relateTrace/relatetrace vendor/relateTrace/relatetrace
COPY vendor/relateTrace/store/relatetrace vendor/relateTrace/store/relatetrace

COPY app.py .

ENV PYTHONPATH=/app/vendor/relateTrace

EXPOSE 8080

CMD ["sh", "-c", "uvicorn app:app --host 0.0.0.0 --port ${PORT:-8080}"]
