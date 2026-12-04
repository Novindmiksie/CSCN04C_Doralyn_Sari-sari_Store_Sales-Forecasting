"""
POST /api/predict

Request body : EITHER JSON  [{"Date": "2026-11-01", "total_sales_php": 1500}, ...]
               OR a CSV (Content-Type: text/csv) with "Date" and "total_sales_php" columns
               ("total_sales_php" is the sales column)
Headers      : X-API-Key: <key>   (required only when the API_KEY env var is set)
Local use    : python predict.py path/to/data.csv
Response body: {
    "method": "knn" | "moving_average",
    "history_days": int,          # calendar days from first to last record
    "horizon_days": int,          # fixed 7-day forecast
    "observed_days": int,         # days that actually had a record
    "filled_days": int,           # gap days that were estimated (NOT treated as zero sales)
    "n_neighbors": int | null,
    "thresholds": {"low_max": float, "high_min": float},
    "interval_level": 80,
    "predictions": [{"date": "YYYY-MM-DD", "predicted_total_sales_php": float,
                     "lower_total_sales_php": float, "upper_total_sales_php": float,
                     "category": "Low|Medium|High"}],
    "warnings": [str, ...],
    "summary": {total_forecast, average_daily, peak_day, slowest_day,
                previous_7_days_total, change_vs_previous_pct},
    "backtest": {days_checked, mean_abs_error, mean_abs_error_pct} | null
}

Environment variables (all optional):
    API_KEY             if set, every request must send a matching X-API-Key header
    ALLOWED_ORIGINS     comma-separated browser origins allowed by CORS ("*" = anyone).
                        Native mobile apps ignore CORS, so leave unset unless you ship a web build.
    RATE_LIMIT_PER_MIN  max requests per client IP per minute (default 30, 0 = off)

Modelling notes
    * Gaps: a day with no record is "unknown", not "zero". Gaps are filled with the average of the
      same weekday (falling back to linear interpolation) and are never used as training targets or
      for the Low/Medium/High thresholds. If the shop was closed, send an explicit 0 for that day.
    * Direct multi-horizon: one KNN model per forecast day (h = 1..7). Each is trained to predict the
      value h days after an "origin" day using only information known at the origin, so forecasts
      never feed on earlier forecasts and errors do not compound.
"""
import calendar
import hmac
import io
import json
import logging
import math
import os
import sys
import time
from collections import defaultdict, deque
from http.server import BaseHTTPRequestHandler

import numpy as np
import pandas as pd
from sklearn.neighbors import KNeighborsRegressor
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import FunctionTransformer, StandardScaler

log = logging.getLogger(__name__)


HORIZON_DAYS = 7          # how many future days to predict
MIN_HISTORY_DAYS = 21     # observed days needed for KNN (3 weekly cycles); below this -> moving average
MAX_NEIGHBORS = 5         # upper bound for k (capped again by training rows)
WARMUP_DAYS = 7           # days of history needed before an origin day can be used for training
MAX_RECORDS = 5000        # request-size guard
MAX_SPAN_DAYS = 3660      # guards against typos like "1900-01-01" creating a giant gap-filled range
MAX_BODY_BYTES = 1_000_000

# Fixed-date Philippine holidays (month, day). Movable ones (Holy Week, Eid, National Heroes Day)
# are not included because their dates change every year.
PH_FIXED_HOLIDAYS = {
    (1, 1), (4, 9), (5, 1), (6, 12), (8, 21), (11, 1), (11, 30),
    (12, 8), (12, 24), (12, 25), (12, 30), (12, 31),
}

# Hand-picked relative importance of each KNN feature (applied AFTER standardising, so a weight of
# 2 means "differences in this feature count twice as much in the distance"). Order matches
# build_features(). Calendar signals lead; recent-level signals support them.
FEATURE_WEIGHTS = np.array([
    1.5, 1.5,   # day-of-week sin / cos
    1.5,        # is_weekend
    0.5, 0.5,   # day-of-month sin / cos
    1.0,        # is_payday
    1.0,        # is_holiday
    1.5,        # same weekday last week
    0.5,        # last known value
    1.0,        # rolling 7-day mean
])


class ValidationError(ValueError):
    """Raised for bad client input -> HTTP 400."""


# ---------------------------------------------------------------------------
# 0. CSV input (read with pandas)
# ---------------------------------------------------------------------------
def _find_column(columns, wanted):
    """Case/whitespace-insensitive column lookup: ' total_sales_php ' matches 'total_sales_php'."""
    for col in columns:
        if str(col).strip().lower() == wanted:
            return col
    return None


def records_from_csv(source):
    """
    Read a CSV (file path, file-like object, or CSV text) with pandas and return
    [{"Date": "YYYY-MM-DD", "total_sales_php": float}, ...] -- the same shape the JSON API uses,
    so everything downstream (validation, forecasting) is unchanged.
    """
    if isinstance(source, str) and "\n" in source:      # raw CSV text, not a path
        source = io.StringIO(source)
    try:
        df = pd.read_csv(source, dtype=str, skipinitialspace=True, encoding_errors="replace")
    except (pd.errors.EmptyDataError, pd.errors.ParserError, UnicodeDecodeError) as exc:
        raise ValidationError(f"Could not read CSV: {exc}")

    date_col = _find_column(df.columns, "date")
    sales_col = _find_column(df.columns, "total_sales_php")
    if date_col is None or sales_col is None:
        raise ValidationError(
            f"CSV must have 'Date' and 'total_sales_php' columns (found: {list(df.columns)})."
        )

    note_col = _find_column(df.columns, "note")
    source_col = _find_column(df.columns, "source")
    selected_cols = [date_col, sales_col] + ([note_col] if note_col is not None else []) + ([source_col] if source_col is not None else [])
    df = df[selected_cols].dropna(subset=[date_col, sales_col], how="all")
    if df.empty:
        raise ValidationError("CSV has no data rows.")

    # Dates -> real datetimes; unparseable ones are reported by row number.
    dates = pd.to_datetime(df[date_col].str.strip(), errors="coerce")
    # Sales -> numbers; tolerate "1,500.50", "$1,500", "\u20b11500".
    cleaned = df[sales_col].str.replace(r"[,\s$\u20b1]", "", regex=True)
    sales_values = pd.to_numeric(cleaned, errors="coerce")

    bad = dates.isna() | sales_values.isna()
    if bad.any():
        first = int(df.index[bad][0])
        raise ValidationError(
            f"CSV row {first + 2}: invalid Date or total_sales_php "
            f"({df.loc[first, date_col]!r}, {df.loc[first, sales_col]!r})."
        )

    records = []
    for index, (parsed_date, amount) in enumerate(zip(dates, sales_values)):
        record = {"Date": parsed_date.strftime("%Y-%m-%d"), "total_sales_php": float(amount)}
        if note_col is not None and pd.notna(df.iloc[index][note_col]) and str(df.iloc[index][note_col]).strip():
            record["note"] = str(df.iloc[index][note_col]).strip()
        if source_col is not None and pd.notna(df.iloc[index][source_col]) and str(df.iloc[index][source_col]).strip():
            record["source"] = str(df.iloc[index][source_col]).strip()
        records.append(record)
    return records


# ---------------------------------------------------------------------------
# 1. Validation + cleaning
# ---------------------------------------------------------------------------
def parse_records(payload):
    if isinstance(payload, dict) and "data" in payload:  # tolerate {"data": [...]}
        payload = payload["data"]
    if not isinstance(payload, list) or not payload:
        raise ValidationError("Body must be a non-empty JSON array of {Date, total_sales_php} objects.")
    if len(payload) > MAX_RECORDS:
        raise ValidationError(f"Too many records (max {MAX_RECORDS}).")

    dates, sales_values = [], []
    for i, row in enumerate(payload):
        if not isinstance(row, dict) or "Date" not in row or (
            "total_sales_php" not in row
        ):
            raise ValidationError(f"Record {i}: expected an object with 'Date' and 'total_sales_php'.")
        date = row["Date"]
        sales_value = row["total_sales_php"]
        if not isinstance(date, str):
            raise ValidationError(f"Record {i}: 'Date' must be a string like '2026-11-01'.")
        if isinstance(sales_value, bool) or not isinstance(sales_value, (int, float)) or not math.isfinite(sales_value):
            raise ValidationError(f"Record {i}: 'total_sales_php' must be a finite number.")
        dates.append(date)
        sales_values.append(float(sales_value))
    return dates, sales_values


def build_daily_series(dates, sales_values):
    """
    Sort, sum duplicate dates, and lay the data on a continuous daily calendar.
    Days with no record are NaN ("unknown") -- NOT zero. See fill_gaps().
    """
    parsed = pd.to_datetime(pd.Series(dates), format="ISO8601", errors="coerce", utc=True)
    if parsed.isna().any():
        bad = int(parsed.isna().idxmax())
        raise ValidationError(f"Record {bad}: invalid date '{dates[bad]}'. Use ISO format YYYY-MM-DD.")
    index = pd.DatetimeIndex(parsed.dt.tz_convert(None).dt.normalize())

    daily = pd.Series(sales_values, index=index).groupby(level=0).sum().sort_index()
    span = (daily.index[-1] - daily.index[0]).days + 1
    if span > MAX_SPAN_DAYS:
        raise ValidationError(f"Date range too long ({span} days, max {MAX_SPAN_DAYS}).")

    full_range = pd.date_range(daily.index[0], daily.index[-1], freq="D")
    return daily.reindex(full_range)  # gaps -> NaN


def fill_gaps(raw):
    """
    Return (filled_series, observed_mask).

    Gap days are estimated from the average of the same weekday (weekly seasonality is the strongest
    pattern in daily sales, and straight-line interpolation would flatten it). A weekday that was
    never observed falls back to linear interpolation. The observed mask lets callers keep these
    estimates out of training targets, thresholds and accuracy checks.
    """
    observed = raw.notna().to_numpy()
    if observed.all():
        return raw, observed

    weekday_mean = raw.groupby(raw.index.dayofweek).mean()
    estimate = pd.Series(
        np.asarray(raw.index.dayofweek.map(weekday_mean), dtype=float), index=raw.index
    )
    filled = raw.fillna(estimate).interpolate(limit_direction="both")
    return filled, observed


# ---------------------------------------------------------------------------
# 2. Feature engineering
# ---------------------------------------------------------------------------
def calendar_features(date):
    """Features that depend only on the target date itself (always known in advance)."""
    dow = date.dayofweek
    dow_angle = 2.0 * math.pi * dow / 7.0
    days_in_month = calendar.monthrange(date.year, date.month)[1]
    # Cyclic day-of-month: the 31st sits next to the 1st instead of at the opposite end.
    dom_angle = 2.0 * math.pi * (date.day - 1) / days_in_month
    # 15th / 30th (kinsenas & katapusan) plus the last day of short months such as February.
    is_payday = date.day == 15 or date.day >= 30 or date.day == days_in_month
    return [
        math.sin(dow_angle),
        math.cos(dow_angle),
        1.0 if dow >= 5 else 0.0,                                  # is_weekend
        math.sin(dom_angle),
        math.cos(dom_angle),
        1.0 if is_payday else 0.0,
        1.0 if (date.month, date.day) in PH_FIXED_HOLIDAYS else 0.0,
    ]


def build_features(target_date, values, origin, horizon):
    """
    Features for predicting `values[origin + horizon]`, using only data up to `origin`
    (no target leakage). For horizons beyond a week, use the latest observed matching weekday.
    """
    target = origin + horizon
    weekday_lag = target - 7 * math.ceil(horizon / 7)
    return calendar_features(target_date) + [
        float(values[weekday_lag]),                          # latest observed matching weekday
        float(values[origin]),                               # last known value
        float(np.mean(values[origin - WARMUP_DAYS + 1:origin + 1])),  # rolling 7-day mean
    ]


def _apply_weights(X):
    return X * FEATURE_WEIGHTS


def _make_model(k):
    return Pipeline([
        ("scaler", StandardScaler()),
        ("weights", FunctionTransformer(_apply_weights)),
        ("knn", KNeighborsRegressor(n_neighbors=k, weights="distance")),
    ])


# ---------------------------------------------------------------------------
# 3. Forecasting
# ---------------------------------------------------------------------------
def forecast_knn(daily, observed, horizon_days=HORIZON_DAYS):
    """
    Direct multi-horizon KNN: a separate model per horizon, so each day is predicted
    from real history, not from the model's own earlier predictions.
    Only rows whose target day was actually observed are used for training.
    Cost: O(H * n) to build features, O(H * n) per prediction -- linear in the history length.
    """
    values = daily.to_numpy(dtype=float)
    dates = daily.index
    n = len(values)
    last = n - 1

    preds, k_used = [], 0
    for h in range(1, horizon_days + 1):
        X, y = [], []
        for origin in range(WARMUP_DAYS - 1, n - h):          # origin + h must exist
            if observed[origin + h]:
                X.append(build_features(dates[origin + h], values, origin, h))
                y.append(values[origin + h])

        day = dates[-1] + pd.Timedelta(days=h)
        if not X:  # extreme gap-heavy input: nothing to learn from for this horizon
            preds.append((day, float(np.mean(values[-WARMUP_DAYS:]))))
            continue

        k = max(1, min(MAX_NEIGHBORS, len(X)))
        k_used = max(k_used, k)
        model = _make_model(k).fit(np.array(X), np.array(y))
        pred = float(model.predict(np.array([build_features(day, values, last, h)]))[0])
        preds.append((day, pred))
    return preds, k_used


def forecast_moving_average(daily, horizon_days=HORIZON_DAYS):
    """Flat forecast at the mean of the last 7 days (used when there is too little history)."""
    level = float(np.mean(daily.to_numpy(dtype=float)[-7:]))
    return [(daily.index[-1] + pd.Timedelta(days=step), level) for step in range(1, horizon_days + 1)]


def categorize(value, low_max, high_min):
    if value <= low_max:
        return "Low"
    if value >= high_min:
        return "High"
    return "Medium"  # ties (e.g. perfectly flat history) land here


def build_summary(daily, preds):
    """Headline numbers for the forecast period plus a comparison with the same number of past days."""
    values = [v for _, v in preds]
    total = float(sum(values))
    peak_i = int(np.argmax(values))
    slow_i = int(np.argmin(values))

    prev_total, change_pct = None, None
    horizon_days = len(preds)
    if len(daily) >= horizon_days:
        prev_total = float(daily.iloc[-horizon_days:].sum())
        if prev_total > 0:
            change_pct = (total - prev_total) / prev_total * 100.0

    def day_info(i):
        return {
            "date": preds[i][0].strftime("%Y-%m-%d"),
            "predicted_total_sales_php": round(values[i], 2),
        }

    return {
        "total_forecast": round(total, 2),
        "average_daily": round(total / len(values), 2),
        "peak_day": day_info(peak_i),
        "slowest_day": day_info(slow_i),
        "previous_7_days_total": round(prev_total, 2) if horizon_days == 7 and prev_total is not None else None,
        "previous_period_total": round(prev_total, 2) if prev_total is not None else None,
        "previous_period_days": horizon_days,
        "change_vs_previous_pct": round(change_pct, 1) if change_pct is not None else None,
    }


def backtest_knn(raw):
    """
    Rough accuracy check: hide the last 7 days, forecast them from the earlier data, then compare with
    what actually happened (only on days that really have a record). Gap-filling is redone on the
    training part alone so nothing from the hidden week leaks in.
    Returns None when there isn't enough data.
    """
    train_raw, test_raw = raw.iloc[:-HORIZON_DAYS], raw.iloc[-HORIZON_DAYS:]
    if int(train_raw.notna().sum()) < MIN_HISTORY_DAYS or not test_raw.notna().any():
        return None
    try:
        train, train_obs = fill_gaps(train_raw)
        preds, _ = forecast_knn(train, train_obs)
        predicted = np.array([v for _, v in preds])
        known = test_raw.notna().to_numpy()
        actual = test_raw.to_numpy(dtype=float)[known]
        mae = float(np.mean(np.abs(predicted[known] - actual)))
        mean_actual = float(np.mean(actual))
        return {
            "days_checked": int(known.sum()),
            "mean_abs_error": round(mae, 2),
            "mean_abs_error_pct": round(mae / mean_actual * 100.0, 1) if mean_actual > 0 else None,
        }
    except Exception:  # a nice-to-have metric must never break the forecast itself
        log.exception("backtest failed")
        return None


def run_forecast(payload, low_threshold=None, high_threshold=None, horizon_days=HORIZON_DAYS):
    if horizon_days != HORIZON_DAYS:
        raise ValidationError("The sales forecast is limited to 7 days.")
    dates, sales_values = parse_records(payload)
    raw = build_daily_series(dates, sales_values)
    daily, observed = fill_gaps(raw)
    n_days = len(daily)
    n_observed = int(observed.sum())
    n_filled = n_days - n_observed
    warnings = []

    if n_filled:
        warnings.append(
            f"{n_filled} day(s) had no record. They were estimated from your usual sales on the same "
            "weekday, not counted as zero. If you were closed, enter 0 for that day."
        )

    if n_observed < MIN_HISTORY_DAYS:
        preds = forecast_moving_average(daily, horizon_days)
        method, k = "moving_average", None
        warnings.append(
            f"Only {n_observed} day(s) with data (minimum {MIN_HISTORY_DAYS} for KNN); "
            "used a 7-day moving average instead."
        )
    else:
        preds, k = forecast_knn(daily, observed, horizon_days)
        method = "knn"

    # Owner cutoffs can override the defaults. The middle band is always derived
    # as the values strictly between the low and high thresholds.
    if (low_threshold is None) != (high_threshold is None):
        raise ValidationError("Provide both low_threshold and high_threshold, or neither.")
    if low_threshold is None:
        low_max, high_min = (
            float(q) for q in np.quantile(daily.to_numpy(dtype=float)[observed], [0.33, 0.66])
        )
    else:
        low_max, high_min = float(low_threshold), float(high_threshold)
        if not math.isfinite(low_max) or not math.isfinite(high_min) or low_max < 0 or high_min <= low_max:
            raise ValidationError("Sales cutoffs must be non-negative, and the high cutoff must be greater than the low cutoff.")

    # An 80% prediction interval based on the spread of the nearest historical
    # analogues for each forecast horizon. This preserves the KNN point forecast
    # while making local uncertainty visible to the owner.
    def interval_for(horizon, center):
        if method == "knn":
            X, y = [], []
            for origin in range(WARMUP_DAYS - 1, len(daily) - horizon):
                if observed[origin + horizon]:
                    X.append(build_features(daily.index[origin + horizon], daily.to_numpy(dtype=float), origin, horizon))
                    y.append(float(daily.iloc[origin + horizon]))
            if len(X) >= 2:
                k = min(MAX_NEIGHBORS, len(X))
                model = _make_model(k).fit(np.asarray(X), np.asarray(y))
                query = np.asarray([build_features(daily.index[-1] + pd.Timedelta(days=horizon), daily.to_numpy(dtype=float), len(daily) - 1, horizon)])
                knn = model.named_steps["knn"]
                distances, indices = knn.kneighbors(model[:-1].transform(query))
                neighbor_sales = np.asarray(y)[indices[0]]
                spread = float(np.quantile(np.abs(neighbor_sales - center), 0.8))
            else:
                spread = 0.0
        else:
            recent = daily.to_numpy(dtype=float)[-7:]
            spread = float(np.quantile(np.abs(recent - np.mean(recent)), 0.8)) if len(recent) > 1 else 0.0
        # Keep a useful interval for flat/small histories; clamp the lower bound
        # because sales cannot be negative.
        margin = max(spread, abs(center) * 0.05, 1.0)
        return round(max(0.0, center - margin), 2), round(center + margin, 2)

    def prediction_row(index, day, value):
        lower, upper = interval_for(index + 1, value)
        return {
            "date": day.strftime("%Y-%m-%d"),
            "predicted_total_sales_php": round(value, 2),
            "lower_total_sales_php": lower,
            "upper_total_sales_php": upper,
            "category": categorize(value, low_max, high_min),
        }

    summary = build_summary(daily, preds)
    backtest = backtest_knn(raw) if method == "knn" else None

    return {
        "method": method,
        "history_days": n_days,
        "observed_days": n_observed,
        "filled_days": n_filled,
        "n_neighbors": k,
        "thresholds": {"low_max": round(low_max, 2), "high_min": round(high_min, 2)},
        "interval_level": 80,
        "horizon_days": horizon_days,
        "predictions": [prediction_row(i, day, value) for i, (day, value) in enumerate(preds)],
        "warnings": warnings,
        "summary": summary,
        "backtest": backtest,
    }


# ---------------------------------------------------------------------------
# 4. Access control: API key, CORS allow-list, per-IP rate limit
# ---------------------------------------------------------------------------
_hits = defaultdict(deque)   # client key -> timestamps of recent requests
_MAX_TRACKED_CLIENTS = 5000


def check_rate_limit(client, limit, window=60.0, now=None):
    """
    Sliding-window limiter. Returns 0 if the request is allowed, otherwise the seconds to wait.
    NOTE: state lives in this process's memory. On serverless platforms each warm instance keeps its
    own counters, so this is a best-effort brake against hammering, not a hard global quota. Use
    Vercel's Firewall rate-limit rules (or Redis/Upstash) for a strict limit.
    """
    if limit <= 0:
        return 0
    now = time.monotonic() if now is None else now
    if len(_hits) > _MAX_TRACKED_CLIENTS:  # memory guard: drop clients with no recent hits
        for key in [k for k, q in _hits.items() if not q or now - q[-1] > window]:
            del _hits[key]
    q = _hits[client]
    while q and now - q[0] >= window:
        q.popleft()
    if len(q) >= limit:
        return max(1, math.ceil(window - (now - q[0])))
    q.append(now)
    return 0


def _env_int(name, default):
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def cors_origin(request_origin):
    """Value for Access-Control-Allow-Origin, or None to send no CORS header at all."""
    allowed = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "").split(",") if o.strip()]
    if "*" in allowed:
        return "*"
    if request_origin and request_origin in allowed:
        return request_origin
    return None


def api_key_ok(provided):
    expected = os.environ.get("API_KEY", "")
    if not expected:      # auth disabled (local development)
        return True
    return hmac.compare_digest((provided or "").encode("utf-8"), expected.encode("utf-8"))


# ---------------------------------------------------------------------------
# 5. Vercel entry point (class MUST be named `handler`)
# ---------------------------------------------------------------------------
class handler(BaseHTTPRequestHandler):
    def _client_id(self):
        forwarded = self.headers.get("X-Forwarded-For", "")
        return (forwarded.split(",")[0].strip() or self.client_address[0]) if forwarded else self.client_address[0]

    def _send(self, status, body=None, extra_headers=None):
        raw = json.dumps(body).encode("utf-8") if body is not None else b""
        self.send_response(status)
        origin = cors_origin(self.headers.get("Origin"))
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-API-Key")
            if origin != "*":
                self.send_header("Vary", "Origin")
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        if body is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        if raw:
            self.wfile.write(raw)

    def do_OPTIONS(self):  # CORS preflight (no key needed; it carries no data)
        self._send(204)

    def do_GET(self):
        self._send(405, {"error": "Use POST with a JSON array of {Date, total_sales_php} objects, or a text/csv body."})

    def do_POST(self):
        try:
            wait = check_rate_limit(self._client_id(), _env_int("RATE_LIMIT_PER_MIN", 30))
            if wait:
                return self._send(
                    429, {"error": "Too many requests. Please wait a moment and try again."},
                    {"Retry-After": str(wait)},
                )
            if not api_key_ok(self.headers.get("X-API-Key")):
                return self._send(401, {"error": "Missing or invalid API key."})

            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                raise ValidationError("Invalid Content-Length header.")
            if length <= 0:
                raise ValidationError("Request body is empty.")
            if length > MAX_BODY_BYTES:
                return self._send(413, {"error": "Request body too large."})

            raw = self.rfile.read(length)
            if self.headers.get("Content-Type", "").lower().startswith("text/csv"):
                payload = records_from_csv(io.BytesIO(raw))
            else:
                try:
                    payload = json.loads(raw.decode("utf-8"))
                except ValueError:  # JSONDecodeError and UnicodeDecodeError both subclass ValueError
                    raise ValidationError("Body is not valid JSON.")

            self._send(200, run_forecast(payload))
        except ValidationError as exc:
            self._send(400, {"error": str(exc)})
        except Exception:  # never leak internals to the client, but do log them for debugging
            log.exception("forecast failed")
            self._send(500, {"error": "Internal error while generating the forecast."})


# ---------------------------------------------------------------------------
# 6. Local run:  python predict.py data.csv
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: python predict.py path/to/data.csv")
    try:
        result = run_forecast(records_from_csv(sys.argv[1]))
    except (ValidationError, OSError) as exc:
        sys.exit(f"Error: {exc}")
    print(json.dumps(result, indent=2))
