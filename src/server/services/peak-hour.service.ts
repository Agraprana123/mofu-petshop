import { prisma } from "@/lib/db";

/**
 * Agregasi jam ramai penjualan.
 *
 * Semua pengelompokan dilakukan di database (PostgreSQL) memakai zona waktu
 * Asia/Jakarta, bukan UTC, supaya "jam 07:00" berarti 07:00 WIB.
 * Kolom `sales.date` disimpan Prisma sebagai TIMESTAMP tanpa zona waktu dalam
 * UTC, jadi dikonversi dulu: date AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Jakarta'.
 */

export interface PeakHourPoint {
  /** 0 = Minggu, 1 = Senin, ... 6 = Sabtu (WIB). -1 untuk gabungan semua hari. */
  weekday: number;
  hour: number;
  invoices: number;
  revenue: number;
  profit: number;
}

export interface PeakHourStats {
  /** Jumlah hari buka (hari dengan minimal 1 faktur) pada periode. */
  openDays: number;
  /** Jumlah hari buka per hari dalam sepekan, index 0 = Minggu. */
  openDaysByWeekday: number[];
  /** Total per jam gabungan semua hari (weekday = -1). */
  allHours: PeakHourPoint[];
  /** Total per hari-per jam. */
  byWeekday: PeakHourPoint[];
}

/** Ekspresi SQL waktu lokal WIB dari kolom `sales.date`. */
const LOCAL_AT = `((s.date AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta')`;

interface CellRow {
  weekday: number;
  hour: number;
  invoices: number;
  revenue: number;
  profit: number;
}

interface OpenDayRow {
  weekday: number;
  days: number;
}

function dayKey(date: Date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(
    2,
    "0"
  )}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

/** Tambah satu hari pada string YYYY-MM-DD tanpa terpengaruh zona waktu server. */
function nextDay(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return value;
  return dayKey(new Date(Date.UTC(year, month - 1, day + 1)));
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function getPeakHourStats(
  from: string,
  to: string
): Promise<PeakHourStats> {
  const safeFrom = ISO_DATE.test(from) ? from : "";
  const safeTo = ISO_DATE.test(to) ? to : "";
  const start = safeFrom ? `${safeFrom} 00:00:00` : "1970-01-01 00:00:00";
  const end = safeTo ? `${nextDay(safeTo)} 00:00:00` : "2999-12-31 00:00:00";

  const [cells, openDayRows] = await Promise.all([
    prisma.$queryRawUnsafe<CellRow[]>(
      `
      WITH item_costs AS (
        SELECT sale_item_id, SUM(qty_base * cost_per_base) AS cogs
        FROM sale_item_batches
        GROUP BY sale_item_id
      ),
      lines AS (
        SELECT
          s.id AS sale_id,
          ${LOCAL_AT} AS local_at,
          si.subtotal - CASE
            WHEN s.subtotal > 0 THEN (si.subtotal / s.subtotal) * s.discount_amount
            ELSE 0
          END AS revenue,
          COALESCE(ic.cogs, 0) AS cogs
        FROM sales s
        JOIN sale_items si ON si.sale_id = s.id
        LEFT JOIN item_costs ic ON ic.sale_item_id = si.id
        WHERE s.payment_status <> 'CANCELLED'
          AND ${LOCAL_AT} >= $1::timestamp
          AND ${LOCAL_AT} < $2::timestamp
      )
      SELECT
        EXTRACT(DOW FROM local_at)::int AS weekday,
        EXTRACT(HOUR FROM local_at)::int AS hour,
        COUNT(DISTINCT sale_id)::int AS invoices,
        COALESCE(SUM(revenue), 0)::float8 AS revenue,
        COALESCE(SUM(revenue) - SUM(cogs), 0)::float8 AS profit
      FROM lines
      GROUP BY 1, 2
      ORDER BY 1, 2
      `,
      start,
      end
    ),
    prisma.$queryRawUnsafe<OpenDayRow[]>(
      `
      SELECT
        EXTRACT(DOW FROM local_day)::int AS weekday,
        COUNT(*)::int AS days
      FROM (
        SELECT DISTINCT (${LOCAL_AT})::date AS local_day
        FROM sales s
        WHERE s.payment_status <> 'CANCELLED'
          AND ${LOCAL_AT} >= $1::timestamp
          AND ${LOCAL_AT} < $2::timestamp
      ) days
      GROUP BY 1
      ORDER BY 1
      `,
      start,
      end
    ),
  ]);

  const openDaysByWeekday = Array.from({ length: 7 }, () => 0);
  let openDays = 0;
  for (const row of openDayRows) {
    openDaysByWeekday[row.weekday] = Number(row.days) || 0;
    openDays += Number(row.days) || 0;
  }

  const byWeekday: PeakHourPoint[] = cells.map((row) => ({
    weekday: Number(row.weekday),
    hour: Number(row.hour),
    invoices: Number(row.invoices) || 0,
    revenue: Math.round(Number(row.revenue) || 0),
    profit: Math.round(Number(row.profit) || 0),
  }));

  const allHours: PeakHourPoint[] = Array.from({ length: 24 }, (_, hour) => {
    const total = byWeekday.filter((cell) => cell.hour === hour);
    return {
      weekday: -1,
      hour,
      invoices: total.reduce((sum, cell) => sum + cell.invoices, 0),
      revenue: total.reduce((sum, cell) => sum + cell.revenue, 0),
      profit: total.reduce((sum, cell) => sum + cell.profit, 0),
    };
  });

  return { openDays, openDaysByWeekday, allHours, byWeekday };
}
