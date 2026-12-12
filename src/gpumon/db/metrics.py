"""Historical metric windows and weighted aggregations."""

# 时间窗 → 秒
WINDOWS: dict[str, int] = {
    "12h": 12 * 3600,
    "24h": 24 * 3600,
    "48h": 48 * 3600,
    "72h": 72 * 3600,
    "1w": 7 * 24 * 3600,
    "2w": 14 * 24 * 3600,
    "1m": 30 * 24 * 3600,
}
