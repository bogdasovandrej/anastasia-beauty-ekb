"""Offline cancellation-risk baseline using the local, contact-free booking export.

Run: python scripts/cancellation_model.py
Requires numpy and scikit-learn. The report stays in the ignored analytics folder.
"""

import argparse
import csv
import json
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np
from sklearn.compose import ColumnTransformer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score, brier_score_loss, log_loss, roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import OneHotEncoder, StandardScaler

ROOT = Path(__file__).resolve().parents[1]
EXPORT = ROOT / 'analytics' / 'zapisi.csv'
REPORT = ROOT / 'analytics' / 'cancellation_model.json'


def features(rows):
    return np.array([
        [int(row['горизонт_дней']), int(row['начало']), int(row['минут']),
         date.fromisoformat(row['день']).weekday(), row['группа']]
        for row in rows
    ], dtype=object)


def labels(rows):
    return np.array([row['статус'] == 'cancelled' for row in rows], dtype=int)


def evaluate(actual, predicted):
    return {
        'roc_auc': float(roc_auc_score(actual, predicted)),
        'average_precision': float(average_precision_score(actual, predicted)),
        'brier_score': float(brier_score_loss(actual, predicted)),
        'log_loss': float(log_loss(actual, predicted, labels=[0, 1])),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cutoff', type=date.fromisoformat, default=date(2026, 10, 1))
    parser.add_argument('--as-of', type=date.fromisoformat,
                        default=datetime.now(timezone(timedelta(hours=5))).date())
    args = parser.parse_args()
    if args.cutoff >= args.as_of:
        parser.error('cutoff must precede as-of date')

    with EXPORT.open(encoding='utf-8-sig', newline='') as source:
        rows = list(csv.DictReader(source, delimiter=';'))
    eligible = [row for row in rows if row['статус'] in ('new', 'cancelled')
                and date.fromisoformat(row['день']) < args.as_of]
    # Training appointments must already have passed when the evaluation period starts.
    # Bookings made before the cutoff for later visits are excluded from both sets.
    train = [row for row in eligible if date.fromisoformat(row['день']) < args.cutoff
             and date.fromisoformat(row['создана']) < args.cutoff]
    test = [row for row in eligible if date.fromisoformat(row['создана']) >= args.cutoff]
    y_train, y_test = labels(train), labels(test)
    if len(set(y_train)) != 2 or len(set(y_test)) != 2:
        raise SystemExit('Both time periods must contain cancelled and non-cancelled bookings.')

    preprocess = ColumnTransformer([
        ('numeric', StandardScaler(), [0, 1, 2]),
        ('categorical', OneHotEncoder(handle_unknown='ignore'), [3, 4]),
    ])
    model = make_pipeline(preprocess, LogisticRegression(C=0.25, max_iter=1000))
    model.fit(features(train), y_train)
    baseline = np.full(len(test), y_train.mean())
    predictions = model.predict_proba(features(test))[:, 1]
    baseline_metrics = evaluate(y_test, baseline)
    model_metrics = evaluate(y_test, predictions)
    report = {
        'target': 'recorded cancellation, not attendance',
        'as_of': str(args.as_of), 'cutoff': str(args.cutoff),
        'total_rows': len(rows), 'train_rows': len(train), 'test_rows': len(test),
        'excluded_rows': len(rows) - len(train) - len(test),
        'train_cancelled': int(y_train.sum()), 'test_cancelled': int(y_test.sum()),
        'baseline': baseline_metrics, 'logistic_regression': model_metrics,
        'limitations': [
            'Cancellation timestamps unavailable; historical labels may have been updated later.',
            'Attendance and actual revenue are not observed.',
            'Small sample, changes in address and services, no validation after relocation.',
        ],
        'production_use': False,
    }
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
