import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { StockInClient } from "./client";

export const dynamic = "force-dynamic";

export default async function StockInPage() {
  const session = await getSession();
  if (!session || (session.role !== "ADMIN" && session.role !== "CASHIER")) {
    redirect("/");
  }

  const [movements, products] = await Promise.all([
    prisma.stockMovement.findMany({
      where: {
        qtyBase: { gt: 0 },
      },
      orderBy: { createdAt: "desc" },
      include: {
        product: {
          include: { baseUnit: true },
        },
        batch: true,
      },
    }),
    prisma.product.findMany({
      where: { isActive: true },
      orderBy: { name: "asc" },
      include: {
        baseUnit: true,
        category: true,
        units: { include: { unit: true } },
        batches: {
          orderBy: { receivedAt: "desc" },
          select: {
            qtyRemaining: true,
            costPerBase: true,
            sellPricePerBase: true,
            receivedAt: true,
          },
        },
      },
    }),
  ]);

  return (
    <StockInClient
      movements={JSON.parse(JSON.stringify(movements))}
      products={JSON.parse(JSON.stringify(products))}
    />
  );
}

