"use server";

import { prisma } from "@/lib/db";
import { revalidatePath } from "next/cache";
import { getSession } from "@/lib/auth";
import { createSale as createSaleService, type CreateSaleInput } from "@/server/services/sales.service";

export interface ActionResult<T = unknown> {
  success?: boolean;
  data?: T;
  error?: string;
}

function formatActorLabel(session: { name: string; role: string }) {
  const roleLabel =
    session.role === "ADMIN"
      ? "Admin"
      : session.role === "CASHIER"
        ? "Kasir"
        : session.role;
  return `${session.name} (${roleLabel})`;
}

export async function createSaleAction(input: CreateSaleInput): Promise<ActionResult> {
  const session = await getSession();
  if (!session) {
    return { error: "Sesi login berakhir. Silakan login ulang." };
  }

  if (!input.items || input.items.length === 0) {
    return { error: "Keranjang belanja kosong. Masukkan minimal 1 barang." };
  }

  for (const item of input.items) {
    if (!item.productId || !item.unitId || Number(item.qty) <= 0) {
      return { error: "Data barang tidak valid atau jumlah qty tidak boleh 0." };
    }
    if (
      item.unitPrice != null &&
      (!Number.isFinite(item.unitPrice) || item.unitPrice < 0)
    ) {
      return { error: "Harga jual tidak boleh negatif." };
    }
  }

  try {
    const sale = await createSaleService({
      ...input,
      actorLabel: formatActorLabel(session),
    });
    revalidateSalePages();
    return {
      success: true,
      data: {
        id: sale.id,
        invoiceNo: sale.invoiceNo,
        total: Number(sale.total),
      },
    };
  } catch (err: unknown) {
    console.error("Create sale error:", err);
    return { error: (err as Error).message || "Gagal memproses transaksi penjualan." };
  }
}

/** Tandai faktur penjualan sebagai selesai / lunas. */
/** Tandai faktur lunas. Faktur yang pernah dibatalkan akan diaktifkan kembali. */
export async function completeSaleAction(id: number): Promise<ActionResult> {
  const session = await getSession();
  if (!session) {
    return { error: "Sesi login berakhir. Silakan login ulang." };
  }

  const actorLabel = formatActorLabel(session);

  try {
    await prisma.$transaction(
      async (tx) => {
        const sale = await tx.sale.findUnique({
          where: { id },
          include: {
            items: {
              include: {
                product: { select: { name: true } },
                allocations: {
                  orderBy: { id: "asc" },
                },
              },
            },
          },
        });

        if (!sale) throw new Error("Faktur penjualan tidak ditemukan.");
        if (sale.paymentStatus === "PAID") {
          return;
        }

        // Faktur biasa (UNPAID / PARTIAL): ubah status secara atomik.
        if (sale.paymentStatus !== "CANCELLED") {
          await tx.sale.updateMany({
            where: { id, paymentStatus: { notIn: ["PAID", "CANCELLED"] } },
            data: { paymentStatus: "PAID" },
          });
          return;
        }

        // Klaim status secara atomik agar tidak bisa diaktifkan ganda secara paralel.
        const claimed = await tx.sale.updateMany({
          where: { id, paymentStatus: "CANCELLED" },
          data: { paymentStatus: "PAID" },
        });
        if (claimed.count === 0) {
          throw new Error(
            "Status faktur berubah saat diproses. Silakan muat ulang halaman."
          );
        }

        // Faktur yang pernah dibatalkan: potong lagi stok sesuai alokasi FIFO secara atomik.
        for (const item of sale.items) {
          for (const allocation of item.allocations) {
            const updated = await tx.stockBatch.updateMany({
              where: {
                id: allocation.batchId,
                qtyRemaining: { gte: allocation.qtyBase },
              },
              data: { qtyRemaining: { decrement: allocation.qtyBase } },
            });

            if (updated.count === 0) {
              const latestBatch = await tx.stockBatch.findUnique({
                where: { id: allocation.batchId },
                select: { qtyRemaining: true },
              });
              throw new Error(
                `Stok "${item.product.name}" tidak cukup untuk mengaktifkan kembali faktur ini. ` +
                  `Batch #${allocation.batchId} hanya tersisa ${Number(
                    latestBatch?.qtyRemaining ?? 0
                  )}.`
              );
            }

            await tx.stockMovement.create({
              data: {
                productId: item.productId,
                batchId: allocation.batchId,
                type: "SALE",
                qtyBase: allocation.qtyBase.mul(-1),
                refType: "SaleItem",
                refId: item.id,
                note: `Pengaktifan kembali faktur ${sale.invoiceNo} • Oleh: ${actorLabel}`,
              },
            });
          }
        }
      },
      { timeout: 15000 }
    );

    revalidateSalePages();
    return { success: true };
  } catch (err: unknown) {
    console.error("Complete sale error:", err);
    return {
      error: (err as Error).message || "Gagal menyelesaikan faktur penjualan.",
    };
  }
}

/**
 * Batalkan faktur penjualan:
 * - klaim status CANCELLED secara atomik agar pembatalan paralel tidak menggandakan stok
 * - stok tiap batch dikembalikan sesuai alokasi FIFO yang tercatat
 * - catat penyesuaian masuk lengkap dengan identitas petugas
 * - status faktur menjadi CANCELLED (riwayat tetap tersimpan)
 */
export async function cancelSaleAction(id: number): Promise<ActionResult> {
  const session = await getSession();
  if (!session) {
    return { error: "Sesi login berakhir. Silakan login ulang." };
  }

  const actorLabel = formatActorLabel(session);

  try {
    await prisma.$transaction(
      async (tx) => {
        const claimed = await tx.sale.updateMany({
          where: { id, paymentStatus: { not: "CANCELLED" } },
          data: { paymentStatus: "CANCELLED" },
        });

        if (claimed.count === 0) {
          const existing = await tx.sale.findUnique({
            where: { id },
            select: { paymentStatus: true },
          });
          if (!existing) throw new Error("Faktur penjualan tidak ditemukan.");
          throw new Error("Faktur penjualan sudah dibatalkan.");
        }

        const sale = await tx.sale.findUniqueOrThrow({
          where: { id },
          include: {
            items: {
              include: { allocations: true },
            },
          },
        });

        for (const item of sale.items) {
          for (const allocation of item.allocations) {
            await tx.stockBatch.update({
              where: { id: allocation.batchId },
              data: { qtyRemaining: { increment: allocation.qtyBase } },
            });

            await tx.stockMovement.create({
              data: {
                productId: item.productId,
                batchId: allocation.batchId,
                type: "ADJUSTMENT",
                qtyBase: allocation.qtyBase,
                refType: "SaleCancel",
                refId: sale.id,
                note: `Pembatalan faktur ${sale.invoiceNo} • Oleh: ${actorLabel}`,
              },
            });
          }
        }
      },
      { timeout: 15000 }
    );

    revalidateSalePages();
    return { success: true };
  } catch (err: unknown) {
    console.error("Cancel sale error:", err);
    return {
      error: (err as Error).message || "Gagal membatalkan faktur penjualan.",
    };
  }
}

function revalidateSalePages() {
  revalidatePath("/transactions/sales");
  revalidatePath("/reports/sales");
  revalidatePath("/reports/profit");
  revalidatePath("/reports/stock");
  revalidatePath("/reports/low-stock");
  revalidatePath("/reports/fast-moving");
  revalidatePath("/reports/slow-moving");
  revalidatePath("/stock/in");
  revalidatePath("/stock/out");
  revalidatePath("/returns");
  revalidatePath("/master/products");
  revalidatePath("/");
}

export async function getSaleDetail(id: number) {
  try {
    const sale = await prisma.sale.findUnique({
      where: { id },
      include: {
        customer: true,
        salesman: true,
        items: {
          include: {
            product: { include: { baseUnit: true } },
            unit: true,
            allocations: {
              include: { batch: true },
            },
          },
        },
      },
    });
    return sale ? JSON.parse(JSON.stringify(sale)) : null;
  } catch (err) {
    console.error("Get sale detail error:", err);
    return null;
  }
}
