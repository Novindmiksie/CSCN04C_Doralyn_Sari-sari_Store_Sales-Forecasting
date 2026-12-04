import csv
import math
import os
from datetime import date, datetime, timedelta
from pathlib import Path
from fastapi import Body, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import List, Optional
from predict import records_from_csv, run_forecast, ValidationError

CSV_PATH = Path(__file__).parent / "Doralyn_Sari-Sari-Store_Total Sales - Sheet1.csv"

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://localhost:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

class SalesRecord(BaseModel):
    Date: str
    total_sales_php: float
    note: Optional[str] = None

class SalesUpdate(BaseModel):
    total_sales_php: float

def read_records():
    try:
        return records_from_csv(CSV_PATH)
    except ValidationError as e:
        raise HTTPException(status_code=500, detail=f"Could not load sales CSV: {e}")

def write_records(records):
    temporary_path = CSV_PATH.with_suffix(CSV_PATH.suffix + ".tmp")
    try:
        with temporary_path.open("w", newline="", encoding="utf-8") as csv_file:
            writer = csv.DictWriter(csv_file, fieldnames=["Date", "total_sales_php", "note", "source"])
            writer.writeheader()
            for record in records:
                writer.writerow({
                    "Date": record["Date"],
                    "total_sales_php": f'{record["total_sales_php"]:g}',
                    "note": record.get("note", ""),
                    "source": record.get("source", "Historical sales"),
                })
        os.replace(temporary_path, CSV_PATH)
    finally:
        if temporary_path.exists():
            temporary_path.unlink()

def parse_record_date(value):
    try:
        return datetime.strptime(value, "%Y-%m-%d").date()
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail="Date must use YYYY-MM-DD format.")

def ensure_recent_editable(value):
    record_date = parse_record_date(value)
    if record_date > date.today():
        raise HTTPException(status_code=422, detail="Future sales dates are not allowed.")
    if record_date < date.today() - timedelta(days=6):
        raise HTTPException(status_code=403, detail="Records that are 7 days old or older cannot be changed.")

def validate_amount(value):
    if not math.isfinite(value) or value < 0:
        raise HTTPException(status_code=422, detail="Sales must be a finite amount of ₱0 or more.")

@app.get("/api/sales-data")
def get_sales_data():
    """Return every valid sales row from the CSV bundled with the backend."""
    return read_records()

@app.post("/api/sales-data")
def create_sales_record(record: SalesRecord):
    record_date = parse_record_date(record.Date)
    if record_date > date.today():
        raise HTTPException(status_code=422, detail="Future sales dates are not allowed.")
    validate_amount(record.total_sales_php)
    records = read_records()
    if any(row["Date"] == record.Date for row in records):
        raise HTTPException(status_code=409, detail="A sales record already exists for this date.")
    if len(records) >= 5000:
        raise HTTPException(status_code=409, detail="The CSV has reached its 5,000 record limit.")
    saved = {"Date": record.Date, "total_sales_php": record.total_sales_php, "note": record.note or "", "source": "Owner entry"}
    records.append(saved)
    records.sort(key=lambda row: row["Date"])
    write_records(records)
    return saved

@app.put("/api/sales-data/{record_date}")
def update_sales_record(record_date: str, update: SalesUpdate):
    ensure_recent_editable(record_date)
    validate_amount(update.total_sales_php)
    records = read_records()
    for record in records:
        if record["Date"] == record_date:
            record["total_sales_php"] = update.total_sales_php
            record["source"] = "Owner entry"
            write_records(records)
            return record
    raise HTTPException(status_code=404, detail="Sales record not found.")

@app.delete("/api/sales-data/{record_date}")
def delete_sales_record(record_date: str):
    ensure_recent_editable(record_date)
    records = read_records()
    remaining = [record for record in records if record["Date"] != record_date]
    if len(remaining) == len(records):
        raise HTTPException(status_code=404, detail="Sales record not found.")
    write_records(remaining)
    return {"deleted": record_date}

@app.post("/api/predict")
def predict(
    records: Optional[List[SalesRecord]] = Body(default=None),
    low_threshold: Optional[float] = None,
    high_threshold: Optional[float] = None,
    horizon_days: int = 7,
):
    try:
        # An omitted body means forecast from the complete bundled CSV.
        payload = (
            [record.dict() for record in records]
            if records is not None
            else records_from_csv(CSV_PATH)
        )
        return run_forecast(payload, low_threshold, high_threshold, horizon_days)
    except ValidationError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:
        raise HTTPException(
            status_code=500,
            detail="An error occurred while generating the forecast."
        )
