"use server";

import {
  getPeakHourStats,
  type PeakHourStats,
} from "@/server/services/peak-hour.service";

/**
 * Statistik jam ramai untuk rentang tanggal terpilih.
 * Dipanggil ulang dari client setiap filter tanggal berubah.
 */
export async function getPeakHourStatsAction(
  from: string,
  to: string
): Promise<PeakHourStats> {
  return getPeakHourStats(from, to);
}
