"use server";

import { prisma } from "@/lib/db";
import { revalidatePath } from "next/cache";
import { getSession } from "@/lib/auth";
import { Decimal } from "@prisma/client/runtime/library";
import {
  calcSellPrice,
  getEffectiveMargin,
} from "@/server/services/pricing.service";

export interface ActionResult<T = unknown> {
  success?: boolean;
  data?: T;
  error?: string;
}

type TxClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

function canManageStock(role: string) {
  return role === "ADMIN" || role === "CASHIER";
}

function formatAuditNote(
  session: { name: string; role: string },
  rawNote?: string | null
) {
  const roleLabel =
    session.role === "ADMIN"
      ? "Admin"
      : session.role === "CASHIER"
        ? "Kasir"
        : session.role;
  const actorTag = `Oleh: ${session.name} (${roleLabel})`;
  const trimmed = rawNote?.trim();
  return trimmed ? `${trimmed} • ${actorTag}` : actorTag;
}

async function deductStockFifo(
  tx: TxClient,
  params: {
    productId: number;
    productName: string;
    baseUnitCode: string;
    qtyBase: Decimal;
    type: "ADJUSTMENT" | "RETURN_OUT";
    refType: string;
    note: string;
    insufficientLabel: string;
  }
) {
  const batches = await tx.stockBatch.findMany({
    where: {
      productId: params.productId,
      qtyRemaining: { gt: 0 },
    },
    orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
  });

  let remaining = params.qtyBase;

  for (const batch of batches) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, batch.qtyRemaining);

    const updated = await tx.stockBatch.updateMany({
      where: {
        id: batch.id,
        qtyRemaining: { gte: take },
      },
      data: {
        qtyRemaining: { decrement: take },
      },
    });

    if (updated.count === 0) {
      throw new Error(
        `Stok "${params.productName}" berubah saat diproses. Silakan coba lagi.`
      );
    }

    await tx.stockMovement.create({
      data: {
        productId: params.productId,
        batchId: batch.id,
        type: params.type,
        qtyBase: take.negated(),
        refType: params.refType,
        refId: batch.id,
        note: params.note,
      },
    });

    remaining = remaining.minus(take);
  }

  if (remaining.gt(0)) {
    throw new Error(
      `Stok "${params.productName}" tidak mencukupi untuk ${params.insufficientLabel}. Kurang ${remaining.toString()} ${params.baseUnitCode}.`
    );
  }
}

function revalidateStockPages() {
  revalidatePath("/stock/in");
  revalidatePath("/stock/out");
  revalidatePath("/returns");
  revalidatePath("/transactions/sales");
  revalidatePath("/reports/stock");
  revalidatePath("/reports/low-stock");
  revalidatePath("/reports/fast-moving");
  revalidatePath("/reports/slow-moving");
  revalidatePath("/master/products");
  revalidatePath("/");
}

export async function createStockAdjustmentAction(input: {
  productId: number;
  qty: number;
  type: "IN" | "OUT";
  /** Satuan kemasan yang dipilih; kosong = satuan dasar produk. */
  unitId?: number;
  costPerBase?: number;
  /** Harga jual per satuan dasar. Kosong = otomatis dari master/margin produk. */
  sellPricePerBase?: number;
  notes?: string;
  /** Tanggal masuk (ISO string) untuk penyesuaian IN. */
  receivedAt?: string;
}): Promise<ActionResult> {
  const session = await getSession();
  if (!session || !canManageStock(session.role)) {
    return {
      error: "Akses ditolak: silakan login sebagai Admin atau Kasir untuk mengubah stok.",
    };
  }

  if (!input.productId || Number(input.qty) <= 0) {
    return { error: "Pilih produk dan masukkan jumlah qty > 0." };
  }
  if (input.sellPricePerBase != null && input.sellPricePerBase < 0) {
    return { error: "Harga jual tidak boleh negatif." };
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const product = await tx.product.findUniqueOrThrow({
        where: { id: input.productId },
        include: { baseUnit: true },
      });

      // Konversi qty dari satuan kemasan yang dipilih ke satuan dasar.
      let qtyBase = new Decimal(input.qty).toDecimalPlaces(3);
      if (input.unitId && input.unitId !== product.baseUnitId) {
        const productUnit = await tx.productUnit.findUnique({
          where: {
            productId_unitId: {
              productId: input.productId,
              unitId: input.unitId,
            },
          },
        });
        if (!productUnit) {
          throw new Error("Satuan kemasan tidak valid untuk produk ini.");
        }
        qtyBase = qtyBase
          .mul(productUnit.conversionToBase)
          .toDecimalPlaces(3);
      }

      if (qtyBase.lte(0)) {
        throw new Error("Jumlah stok harus lebih dari 0.");
      }

      const note = formatAuditNote(session, input.notes);
      const rawReceivedAt = input.receivedAt
        ? new Date(input.receivedAt)
        : new Date();
      if (Number.isNaN(rawReceivedAt.getTime())) {
        throw new Error("Tanggal masuk tidak valid.");
      }
      // Kalau tanggal yang dipilih hari ini, pakai jam sekarang supaya
      // urutan riwayat & FIFO tetap kronologis. Tanggal lampau tetap dipertahankan.
      const now = new Date();
      const receivedAt =
        rawReceivedAt.toDateString() === now.toDateString()
          ? now
          : rawReceivedAt;

      if (input.type === "IN") {
        // Stok Masuk (Penyesuaian Opname Positif)
        const cost = new Decimal(input.costPerBase ?? 0).toDecimalPlaces(4);

        // Harga jual batch: input manual → harga master → margin produk.
        let sellPricePerBase = new Decimal(
          input.sellPricePerBase ?? 0
        ).toDecimalPlaces(4);
        let marginPercent = new Decimal(0);

        const calcMargin = () =>
          cost.gt(0)
            ? sellPricePerBase
              .minus(cost)
              .div(cost)
              .mul(100)
              .toDecimalPlaces(2)
            : new Decimal(0);

        if (sellPricePerBase.gt(0)) {
          marginPercent = calcMargin();
        } else if (product.sellPrice && product.sellPrice.gt(0)) {
          sellPricePerBase = product.sellPrice;
          marginPercent = calcMargin();
        } else if (cost.gt(0)) {
          marginPercent = await getEffectiveMargin(tx, input.productId);
          sellPricePerBase = calcSellPrice(cost, marginPercent);
        }

        const batch = await tx.stockBatch.create({
          data: {
            productId: input.productId,
            qtyIn: qtyBase,
            qtyRemaining: qtyBase,
            costPerBase: cost,
            marginPercent,
            sellPricePerBase,
            receivedAt,
          },
        });

        await tx.stockMovement.create({
          data: {
            productId: input.productId,
            batchId: batch.id,
            type: "ADJUSTMENT",
            qtyBase, // positif
            refType: "ManualAdjustmentIn",
            refId: batch.id,
            note,
            createdAt: receivedAt,
          },
        });
      } else {
        // Stok Keluar (Penyesuaian Rusak / Hilang / Opname Negatif - FIFO)
        await deductStockFifo(tx, {
          productId: input.productId,
          productName: product.name,
          baseUnitCode: product.baseUnit.code,
          qtyBase,
          type: "ADJUSTMENT",
          refType: "ManualAdjustmentOut",
          note,
          insufficientLabel: "dikeluarkan",
        });
      }

      revalidateStockPages();

      return { success: true };
    });
  } catch (err: unknown) {
    console.error("Adjustment error:", err);
    return { error: (err as Error).message || "Gagal melakukan penyesuaian stok." };
  }
}

export async function createReturnAction(input: {
  type: "RETURN_IN" | "RETURN_OUT"; // RETURN_IN = Customer retur (masuk), RETURN_OUT = Retur ke Supplier (keluar)
  productId: number;
  qty: number;
  invoiceNo?: string;
  notes: string;
}): Promise<ActionResult> {
  const session = await getSession();
  if (!session || !canManageStock(session.role)) {
    return {
      error: "Akses ditolak: silakan login sebagai Admin atau Kasir untuk memproses retur.",
    };
  }

  if (!input.productId || Number(input.qty) <= 0) {
    return { error: "Pilih produk dan masukkan jumlah qty > 0." };
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const product = await tx.product.findUniqueOrThrow({
        where: { id: input.productId },
        include: { baseUnit: true },
      });

      const qtyDecimal = new Decimal(input.qty).toDecimalPlaces(3);
      if (qtyDecimal.lte(0)) {
        throw new Error("Jumlah retur harus lebih dari 0.");
      }

      const note = formatAuditNote(session, input.notes);

      if (input.type === "RETURN_IN") {
        // Customer Return: barang kembali ke toko (menambah stok)
        // Cari batch terakhir atau buat layer batch pengembalian
        const latestBatch = await tx.stockBatch.findFirst({
          where: { productId: input.productId },
          orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
        });

        const cost = latestBatch ? latestBatch.costPerBase : new Decimal(0);
        const sellPricePerBase =
          latestBatch?.sellPricePerBase && latestBatch.sellPricePerBase.gt(0)
            ? latestBatch.sellPricePerBase
            : product.sellPrice ?? new Decimal(0);

        const batch = await tx.stockBatch.create({
          data: {
            productId: input.productId,
            qtyIn: qtyDecimal,
            qtyRemaining: qtyDecimal,
            costPerBase: cost,
            marginPercent: latestBatch?.marginPercent ?? new Decimal(0),
            sellPricePerBase,
            receivedAt: new Date(),
          },
        });

        await tx.stockMovement.create({
          data: {
            productId: input.productId,
            batchId: batch.id,
            type: "RETURN_IN",
            qtyBase: qtyDecimal,
            refType: input.invoiceNo ? `Invoice:${input.invoiceNo}` : "CustomerReturn",
            refId: batch.id,
            note,
          },
        });
      } else {
        // Supplier Return: barang dikembalikan ke supplier (mengurangi stok FIFO)
        await deductStockFifo(tx, {
          productId: input.productId,
          productName: product.name,
          baseUnitCode: product.baseUnit.code,
          qtyBase: qtyDecimal,
          type: "RETURN_OUT",
          refType: input.invoiceNo ? `Invoice:${input.invoiceNo}` : "SupplierReturn",
          note,
          insufficientLabel: "diretur ke supplier",
        });
      }

      revalidateStockPages();

      return { success: true };
    });
  } catch (err: unknown) {
    console.error("Return error:", err);
    return { error: (err as Error).message || "Gagal memproses transaksi retur." };
  }
}

