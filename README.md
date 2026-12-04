# Doralyn Sari-sari Store Sales

A small React dashboard for entering daily sales, viewing sales history, and generating a seven-day sales outlook.

## Features

- **Dashboard:** last-week sales, typical daily sales, quick sales entry, and the sales history chart.
- **Forecast:** generates a seven-day estimate with a likely range. Low, Medium, and High colors mark sales levels. Estimates are rough because the sample history is limited.
- **Sales Level:** default cutoffs are filled from the sales history and can be adjusted in the header.
- **History of Sales:** search, filter, and sort records by date, total sales, or sales level.
- **Record maintenance:** recent records can be edited or deleted. Records that are seven days old or older are locked. Changes are saved to the CSV.

## Run the app

Open two terminals from the project folder.

In the first terminal, install the Python packages and start the sales API:

```bash
cd backend
python3 -m pip install fastapi uvicorn pandas numpy scikit-learn
python3 -m uvicorn main:app --reload --port 8000
```

In the second terminal, start the React app:

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173`. The frontend expects the API at `http://localhost:8000` by default.

## Sales data

The app reads and updates `backend/Doralyn_Sari-Sari-Store_Total Sales - Sheet1.csv`. Sales CSV files and holdout split data are intentionally excluded from GitHub. To run the app with the store data, place the authorized CSV at that path locally. Do not commit or upload the sales CSV or derived sales evaluation results.

See [CSV_DATA_SETUP.txt](CSV_DATA_SETUP.txt) for steps to download the private data from the group's Google Drive and run the app locally.
