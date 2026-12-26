FROM ghcr.io/astral-sh/uv:0.13.6 AS uv
FROM python:3.12-slim
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,id=booking-api-uv,target=/root/.cache/uv UV_LINK_MODE=copy uv sync --locked --no-dev && useradd --system --uid 10001 booking
COPY app app
COPY alembic.ini .
COPY migrations migrations
ARG APP_VERSION
ENV APP_VERSION=$APP_VERSION
ENV PATH="/app/.venv/bin:$PATH" PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER booking
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
