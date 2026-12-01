import { prisma } from "@/lib/db";
import { getPeakHourStats } from "@/server/services/peak-hour.service";
import { ProfitReportClient } from "./client";

export const dynamic = "force-dynamic";

const wibDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Jakarta",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Kunci tanggal WIB (YYYY-MM-DD) agar konsisten di server UTC maupun client. */
function dateKey(date: Date) {
  return wibDateFormat.format(date);
}

export default async function ProfitReportPage() {
  const saleItems = await prisma.saleItem.findMany({
    where: { sale: { paymentStatus: { not: "CANCELLED" } } },
    orderBy: { sale: { date: "desc" } },
    include: {
      sale: true,
      product: { include: { baseUnit: true } },
      unit: true,
      allocations: true,
    },
  });

  const records = saleItems.map((item) => {
    // Diskon faktur dialokasikan proporsional ke tiap item agar laba bersih akurat.
    const saleSubtotal = Number(item.sale.subtotal);
    const saleDiscount = Number(item.sale.discountAmount);
    const itemRevenue = Number(item.subtotal);
    const itemDiscount =
      saleSubtotal > 0 ? (itemRevenue / saleSubtotal) * saleDiscount : 0;
    const revenue = itemRevenue - itemDiscount;
    const cogs = item.allocations.reduce(
      (sum, a) => sum + Number(a.qtyBase) * Number(a.costPerBase),
      0
    );
    const grossProfit = revenue - cogs;
    const marginPercent = revenue > 0 ? (grossProfit / revenue) * 100 : 0;

    return {
      id: item.id,
      invoiceNo: item.sale.invoiceNo,
      date: item.sale.date,
      productName: item.product.name,
      productCode: item.product.code,
      unitCode: item.unit.code,
      qty: Number(item.qty),
      revenue,
      cogs: Math.round(cogs),
      grossProfit: Math.round(grossProfit),
      marginPercent: Math.round(marginPercent * 10) / 10,
    };
  });

  const now = new Date();
  const defaultTo = dateKey(now);
  // Default tampilkan seluruh data yang ada; kalau kosong, mulai awal bulan.
  const defaultFrom =
    records.length > 0
      ? dateKey(new Date(records[records.length - 1].date))
      : dateKey(new Date(now.getFullYear(), now.getMonth(), 1));

  // Agregasi jam ramai dihitung di database (WIB), bukan di browser.
  const peakHours = await getPeakHourStats(defaultFrom, defaultTo);

  return (
    <ProfitReportClient
      records={JSON.parse(JSON.stringify(records))}
      defaultFrom={defaultFrom}
      defaultTo={defaultTo}
      peakHours={JSON.parse(JSON.stringify(peakHours))}
    />
  );
}

