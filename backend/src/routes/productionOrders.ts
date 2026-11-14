import { Router, type Request, type Response, type NextFunction } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { getPresignedDownloadUrl } from "../lib/minio.js";
import { requireAuth } from "../middleware/auth.js";
import { resolveRequestContext, type RequestContext } from "../middleware/requestContext.js";
import {
  ForbiddenError,
  NotFoundError,
  assertObjectAccess,
} from "../lib/objectAuth.js";
import {
  operationalWeekOf,
  flattenServicesFromBudgetNotes,
  isWeekClosed,
} from "../lib/weekUtils.js";
import {
  finalizeProductionOrder,
  type FinalizeProductionOrderOptions,
} from "../services/weeklogService.js";
import { sendEmail } from "../lib/email/resend.js";
import {
  notifyOrderAssigned,
  notifyCorrectionRequested,
  notifyObservationAdded,
  notifyProductionStatusChanged,
  getWorkspaceManagerUserIds,
} from "../services/notificationService.js";

export const productionOrdersRouter = Router();

productionOrdersRouter.use(requireAuth);
productionOrdersRouter.use(resolveRequestContext);

function genCode(): string {
  return `PO-${Date.now().toString(36).toUpperCase()}`;
}

function mapOrder(o: any) {
  if (!o) return null;

  let computedTotal: number | null = null;
  if (o.budgetRevision?.finalTotal != null) {
    computedTotal = Number(o.budgetRevision.finalTotal);
  } else if (Array.isArray(o.performedServices) && o.performedServices.length > 0) {
    computedTotal = o.performedServices.reduce((sum: number, s: any) => {
      const q = Number(s.quantity ?? 1) || 1;
      const pu = Number(s.unit_price ?? s.unitPrice ?? s.price ?? 0) || 0;
      return sum + (Number(s.total) || (q * pu));
    }, 0);
  }

  const effectiveCurrency =
    o.currencyCode ||
    o.budgetRevision?.currencyCode ||
    "EUR";

  return {
    id: o.id,
    workspace_id: o.workspaceId,
    workspaceId: o.workspaceId,
    code: o.code,
    client_id: o.clientId,
    clientId: o.clientId,
    client_name: o.clientName,
    clientName: o.clientName,
    technician_user_id: o.technicianUserId,
    technicianUserId: o.technicianUserId,
    technician_name: o.technicianName,
    technicianName: o.technicianName,
    platform: o.platform,
    insurer: o.insurer,
    license_plate: o.licensePlate,
    licensePlate: o.licensePlate,
    vin: o.vin,
    brand: o.brand,
    model: o.model,
    color: o.color,
    notes: o.notes,
    priority: o.priority,
    status: o.status,
    commercial_status: o.commercialStatus,
    commercialStatus: o.commercialStatus,
    service_order_id: o.serviceOrderId,
    serviceOrderId: o.serviceOrderId,
    budget_id: o.budgetId,
    budgetId: o.budgetId,
    budget_code: o.budget?.code || null,
    budgetCode: o.budget?.code || null,
    budget_revision_id: o.budgetRevisionId,
    budgetRevisionId: o.budgetRevisionId,
    due_at: o.dueAt?.toISOString?.() ?? (o.dueAt ? String(o.dueAt) : null),
    dueAt: o.dueAt?.toISOString?.() ?? (o.dueAt ? String(o.dueAt) : null),
    operational_site_key: o.operationalSiteKey,
    operationalSiteKey: o.operationalSiteKey,
    currency_code: effectiveCurrency,
    currencyCode: effectiveCurrency,
    currency: effectiveCurrency,
    total: computedTotal,
    total_amount: computedTotal,
    recognized_total: o.status === "delivered" ? computedTotal : null,
    recognizedTotal: o.status === "delivered" ? computedTotal : null,
    performed_services: o.performedServices,
    performedServices: o.performedServices,
    started_at: o.startedAt?.toISOString?.() ?? (o.startedAt ? String(o.startedAt) : null),
    startedAt: o.startedAt?.toISOString?.() ?? (o.startedAt ? String(o.startedAt) : null),
    finished_at: o.finishedAt?.toISOString?.() ?? (o.finishedAt ? String(o.finishedAt) : null),
    finishedAt: o.finishedAt?.toISOString?.() ?? (o.finishedAt ? String(o.finishedAt) : null),
    delivered_at: o.deliveredAt?.toISOString?.() ?? (o.deliveredAt ? String(o.deliveredAt) : null),
    deliveredAt: o.deliveredAt?.toISOString?.() ?? (o.deliveredAt ? String(o.deliveredAt) : null),
    created_by: o.createdBy,
    createdBy: o.createdBy,
    created_at: o.createdAt?.toISOString?.() ?? (o.createdAt ? String(o.createdAt) : null),
    createdAt: o.createdAt?.toISOString?.() ?? (o.createdAt ? String(o.createdAt) : null),
    updated_at: o.updatedAt?.toISOString?.() ?? (o.updatedAt ? String(o.updatedAt) : null),
    updatedAt: o.updatedAt?.toISOString?.() ?? (o.updatedAt ? String(o.updatedAt) : null),
        current_stage: o.currentStage || 'awaiting_start',
    currentStage: o.currentStage || 'awaiting_start',
    recommended_route: o.recommendedRoute || null,
    recommendedRoute: o.recommendedRoute || null,
    stage_history: o.stageHistory || [],
    stageHistory: o.stageHistory || [],
    paused_reason: o.pausedReason || null,
    pausedReason: o.pausedReason || null,
    paused_previous_stage: o.pausedPreviousStage || null,
    pausedPreviousStage: o.pausedPreviousStage || null,
    photos: Array.isArray(o.photos) ? o.photos : undefined,
  };
}

function parseDate(v: unknown): Date | null {
  if (!v || v === "") return null;
  const d = new Date(v as string);
  return isNaN(d.getTime()) ? null : d;
}

import { validateTechnicianAssignment } from "../lib/objectAuth.js";
export { validateTechnicianAssignment };


// ---------------------------------------------------------------------------
// Helpers: Pastas semana + veículo no WEEKLOG (Document.type="folder" nativo)
// e link de fotos da Produção para o veículo (mesmo storage_path → NÃO duplica
// bytes no storage). ZERO migrations, tudo sobre tabela `documents` existente.
// ---------------------------------------------------------------------------
const DOC_ENTITY_TYPE_WEEKLOG = "service_order";
const DOC_MODULE_WEEKLOG = "orders"; // compatível com HierarchyExplorer do WEEKLOG

function sanitizeFolderName(raw: string | null | undefined): string {
  if (!raw) return "UNTITLED";
  return String(raw)
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase() || "UNTITLED";
}

function vehicleFolderName(
  brand: string | null | undefined,
  model: string | null | undefined,
  licensePlate: string | null | undefined,
): string {
  const vehicle = sanitizeFolderName([brand, model].filter(Boolean).join(" "));
  const plate = sanitizeFolderName(licensePlate || "SEM-MATRICULA");
  return `${vehicle} - ${plate}`;
}

async function upsertWeekFolder(
  workspaceId: string,
  userId: string,
  weekNumber: number,
  yearReference: number,
  retificacao: boolean = false,
): Promise<{ id: string; created: boolean }> {
  const name = retificacao
    ? `Week ${String(weekNumber).padStart(2, "0")} — Retificação`
    : `Week ${String(weekNumber).padStart(2, "0")}`;
  try {
    const found = await prisma.document.findFirst({
      where: {
        workspaceId,
        entityType: DOC_ENTITY_TYPE_WEEKLOG,
        module: DOC_MODULE_WEEKLOG,
        type: "folder",
        parentId: null,
        name,
      },
      select: { id: true },
    });
    if (found) return { id: found.id, created: false };

    const created = await prisma.document.create({
      data: {
        workspaceId,
        entityType: DOC_ENTITY_TYPE_WEEKLOG,
        module: DOC_MODULE_WEEKLOG,
        type: "folder",
        parentId: null,
        name,
        displayName: `${name} · ${yearReference}${retificacao ? " · Atrasado" : ""}`,
        uploadedBy: userId || null,
      },
      select: { id: true },
    });
    return { id: created.id, created: true };
  } catch (err) {
    console.error("[weeklog][folders] Falha upsertWeekFolder:", err);
    throw err;
  }
}

async function upsertVehicleFolder(
  workspaceId: string,
  userId: string,
  weekFolderId: string,
  brand: string | null | undefined,
  model: string | null | undefined,
  licensePlate: string | null | undefined,
): Promise<{ id: string; created: boolean }> {
  const name = vehicleFolderName(brand, model, licensePlate);
  try {
    const found = await prisma.document.findFirst({
      where: {
        workspaceId,
        entityType: DOC_ENTITY_TYPE_WEEKLOG,
        module: DOC_MODULE_WEEKLOG,
        type: "folder",
        parentId: weekFolderId,
        name,
      },
      select: { id: true },
    });
    if (found) return { id: found.id, created: false };

    const created = await prisma.document.create({
      data: {
        workspaceId,
        entityType: DOC_ENTITY_TYPE_WEEKLOG,
        module: DOC_MODULE_WEEKLOG,
        type: "folder",
        parentId: weekFolderId,
        name,
        uploadedBy: userId || null,
      },
      select: { id: true },
    });
    return { id: created.id, created: true };
  } catch (err) {
    console.error("[weeklog][folders] Falha upsertVehicleFolder:", err);
    throw err;
  }
}

async function ensureWeekVehicleFoldersAndLinkPhotos(
  po: {
    id: string;
    workspaceId: string;
    brand: string | null;
    model: string | null;
    licensePlate: string | null;
    photos?: Array<{ id: string; storagePath: string; category: string; caption: string | null; sizeBytes: number | null; uploadedBy: string }>;
  },
  userId: string,
  weekNumber: number,
  yearReference: number,
  _serviceOrderId: string,
  retificacao: boolean = false,
): Promise<{
  week_folder_id: string | null;
  vehicle_folder_id: string | null;
  week_folder_created: boolean;
  vehicle_folder_created: boolean;
  linked_photos_count: number;
  skipped_photos_count: number;
  errors: string[];
}> {
  const result = {
    week_folder_id: null as string | null,
    vehicle_folder_id: null as string | null,
    week_folder_created: false,
    vehicle_folder_created: false,
    linked_photos_count: 0,
    skipped_photos_count: 0,
    errors: [] as string[],
  };
  try {
    const photos = po.photos || [];

    // 1) Criar/buscar Week XX folder (raiz) — com ou sem retificação
    const wk = await upsertWeekFolder(po.workspaceId, userId, weekNumber, yearReference, retificacao);
    result.week_folder_id = wk.id;
    result.week_folder_created = wk.created;

    // 2) Criar/buscar Veículo folder filho
    const vh = await upsertVehicleFolder(po.workspaceId, userId, wk.id, po.brand, po.model, po.licensePlate);
    result.vehicle_folder_id = vh.id;
    result.vehicle_folder_created = vh.created;

    // 3) Linkar cada ProductionPhoto como Document(type=file) filho do veículo
    //    (reusa storage_path da foto — NÃO duplica binário no storage)
    for (const photo of photos) {
      try {
        if (!photo.storagePath) {
          result.skipped_photos_count += 1;
          continue;
        }
        // idempotência: já existe Document com este storagePath sob este vehicleFolder?
        const already = await prisma.document.findFirst({
          where: {
            workspaceId: po.workspaceId,
            parentId: vh.id,
            storagePath: photo.storagePath,
          },
          select: { id: true },
        });
        if (already) {
          result.skipped_photos_count += 1;
          continue;
        }

        const ext = photo.storagePath.split(".").pop() || "";
        const safeCaption = photo.caption && photo.caption.trim().length > 0 ? photo.caption : `${photo.category || "photo"}_${photo.id.slice(0, 8)}`;
        const name = ext ? `${safeCaption}.${ext}` : safeCaption;

        await prisma.document.create({
          data: {
            workspaceId: po.workspaceId,
            entityType: DOC_ENTITY_TYPE_WEEKLOG,
            module: DOC_MODULE_WEEKLOG,
            type: "file",
            parentId: vh.id,
            name,
            displayName: photo.caption || null,
            storagePath: photo.storagePath,
            sizeBytes: photo.sizeBytes ?? null,
            uploadedBy: photo.uploadedBy || userId || null,
          },
        });
        result.linked_photos_count += 1;
      } catch (pErr) {
        result.skipped_photos_count += 1;
        result.errors.push(`photo ${photo.id}: ${pErr instanceof Error ? pErr.message : String(pErr)}`);
      }
    }

    return result;
  } catch (err) {
    result.errors.push(err instanceof Error ? err.message : String(err));
    return result;
  }
}

// ---------------------------------------------------------------------------
// Hook: Produção → WEEKLOG automático.
// Regra: Quando ProductionOrder status = "delivered" (Finalizado), cria OU
// atualiza uma entrada ServiceOrder (WEEKLOG) com a semana operacional correta
// (domingo a sábado). Usa production_orders.service_order_id como chave
// idempotente — NÃO duplica, sempre atualiza se já houver vínculo.
// NÃO quebra lógica atual: ordens de pagamento continuam independentes.
// Cria também a hierarquia de pastas Week XX / Veículo e linka as fotos.
// ---------------------------------------------------------------------------
async function upsertWeeklogFromProduction(
  poId: string,
  userId: string,
): Promise<{ weeklog?: any; action?: "created" | "updated" | "skipped"; reason?: string; folders?: any }> {
  try {
    const po = await prisma.productionOrder.findUnique({ where: { id: poId }, include: { photos: true } });
    if (!po) return { action: "skipped", reason: "production_order_not_found" };
    if (po.status !== "delivered") return { action: "skipped", reason: "not_finalized" };

    const refDate = po.deliveredAt ?? po.finishedAt ?? new Date();
    const weekInfo = operationalWeekOf(refDate);

    // --- PROMPT 5: RETIFICAÇÃO (semana original vs semana finalização real) ---
    // Semana original esperada (de entrada/criação/início de produção) como referência.
    const originalDate = po.startedAt ?? po.dueAt ?? po.createdAt ?? refDate;
    const originalWeekInfo = operationalWeekOf(originalDate);
    const isRetificacao =
      originalWeekInfo.weekNumber !== weekInfo.weekNumber ||
      originalWeekInfo.yearReference !== weekInfo.yearReference;

    // Efetivo (se retificação → usar a ORIGINAL com sufixo A: W26A / pasta "Week 26 — Retificação").
    // Semana finalizada (data real entrega continua salva como meta-info em operational.base).
    let effective = isRetificacao
      ? {
          week: `${originalWeekInfo.yearReference}-W${String(originalWeekInfo.weekNumber).padStart(2, "0")}A`, // 2026-W26A
          yearReference: originalWeekInfo.yearReference,
          weekNumber: originalWeekInfo.weekNumber,
          weekDisplay: `Week ${String(originalWeekInfo.weekNumber).padStart(2, "0")} — Retificação`,
          weekShortDisplay: `${String(originalWeekInfo.weekNumber).padStart(2, "0")}A · Retificação`,
        }
      : {
          week: weekInfo.week,
          yearReference: weekInfo.yearReference,
          weekNumber: weekInfo.weekNumber,
          weekDisplay: weekInfo.displayShort,
          weekShortDisplay: weekInfo.displayShort,
        };

    // -----------------------------------------------------------------------
    // PROMPT 6: Regra de FECHAMENTO SEMANAL
    // - Se NÃO é retificação (registro NORMAL) e a semana do delivery está
    //   FECHADA (hoje > sábado fim da semana) → NÃO cria/atualiza na semana
    //   antiga (REGRA 2). Automaticamente encaixa na SEMANA ATUAL (REGRA 3).
    // - Retificações NÃO são bloqueadas (REGRA 4): elas sempre podem entrar
    //   mesmo após fechamento, com o sufixo A apontando para semana original.
    // -----------------------------------------------------------------------
    if (!isRetificacao && isWeekClosed(effective.week)) {
      const todayWeek = operationalWeekOf(new Date());
      effective = {
        week: todayWeek.week,
        yearReference: todayWeek.yearReference,
        weekNumber: todayWeek.weekNumber,
        weekDisplay: todayWeek.displayShort,
        weekShortDisplay: todayWeek.displayShort,
      };
    }

    const { items: svc, total: budgetTotal } = flattenServicesFromBudgetNotes(po.notes ?? null);
    const s1 = svc[0] ?? null;
    const s2 = svc[1] ?? null;
    const s3 = svc[2] ?? null;
    const s4 = svc[3] ?? null;

    const carNameParts = [po.brand, po.model, po.color].filter(Boolean).join(" ") || null;
    // Carrega distributionSnapshot existente (com validações salvas anteriormente, se existir)
    // — declarado ANTES de usar no operational_document merge.
    const existingDistributionSnapshot = po.serviceOrderId
      ? (await prisma.serviceOrder.findUnique({ where: { id: po.serviceOrderId }, select: { distributionSnapshot: true } }))?.distributionSnapshot ?? null
      : null;
    const existingDist = existingDistributionSnapshot || null;
    const existingOperational = (existingDist && typeof existingDist === "object" && (existingDist as any).operational_document) || {};
    // ---------------------------------------------------------------------
    // PROMPT 6 REGRA 9: Validação já registrada PRESERVADA e NÃO SOBRESCRITA
    // por nova execução automática do hook de produção.
    // - Se existir validation.xxx com situation=oui ou historico preenchido,
    //   mantemos o validation intacto sem nenhum spread/merge perigoso.
    // - O mesmo para retificativa já salva pelo Dialog.
    // ---------------------------------------------------------------------
    const preserved: Record<string, unknown> = {};
    for (const k of ["validation", "retificativa", "historico", "historico_validacoes"] as const) {
      const v = (existingOperational as any)?.[k];
      if (v !== undefined && v !== null) {
        if (typeof v !== "object" || Array.isArray(v)) {
          if (Array.isArray(v) ? v.length > 0 : true) preserved[k] = v;
        } else if (Object.keys(v as any).length > 0) {
          preserved[k] = v;
        }
      }
    }
    const distributionSnapshot = {
      ...(existingDist && typeof existingDist === "object" ? (existingDist as Record<string, unknown>) : {}),
      operational_document: {
        ...(existingOperational as Record<string, unknown>),
        ...preserved,
        base: {
          ...((existingOperational as any)?.base && typeof (existingOperational as any).base === "object"
            ? ((existingOperational as any).base as Record<string, unknown>)
            : {}),
          vin: po.vin ?? null,
          insurer: po.insurer ?? null,
          delivered_at: (po.deliveredAt ?? refDate).toISOString(),
          brand: po.brand ?? null,
          model: po.model ?? null,
          color: po.color ?? null,
          production_order_id: po.id,
          production_code: po.code ?? null,
          week_number: effective.weekNumber,
          week_display: effective.weekShortDisplay,
          photos_count: (po.photos ?? []).length,
          retificacao: isRetificacao,
          semana_original: {
            week: originalWeekInfo.week,
            week_number: originalWeekInfo.weekNumber,
            display: originalWeekInfo.displayShort,
            year_reference: originalWeekInfo.yearReference,
            data_referencia: originalDate.toISOString(),
          },
          semana_finalizacao: {
            week: weekInfo.week,
            week_number: weekInfo.weekNumber,
            display: weekInfo.displayShort,
            year_reference: weekInfo.yearReference,
            data_real: refDate.toISOString(),
          },
          data_entrega_real: refDate.toISOString(),
        },
      },
    };
    const weeklogData = {
      workspaceId: po.workspaceId,
      visibilityScope: "workspace" as const,
      userId: userId || po.createdBy || "",
      assignedUserId: po.technicianUserId || userId || po.createdBy || "",
      clientId: po.clientId ?? null,
      clientName: po.clientName ?? "",
      carName: carNameParts ? String(carNameParts) : null,
      licensePlate: po.licensePlate ?? null,
      platform: po.platform ?? null,
      operationalUnit: null,
      groupId: null,
      week: effective.week,
      yearReference: effective.yearReference,
      technicianName: po.technicianName ?? "",
      technicianEarning: null,
      technicianPercentage: null,
      service1Name: s1 ? s1.desc : null,
      service1Price: s1 ? (isFinite(s1.price) ? s1.price : null) : null,
      service2Name: s2 ? s2.desc : null,
      service2Price: s2 ? (isFinite(s2.price) ? s2.price : null) : null,
      service3Name: s3 ? s3.desc : null,
      service3Price: s3 ? (isFinite(s3.price) ? s3.price : null) : null,
      service4Name: s4 ? s4.desc : null,
      service4Price: s4 ? (isFinite(s4.price) ? s4.price : null) : null,
      total: budgetTotal > 0 ? budgetTotal : null,
      status: "confirmed" as const,
      distributionSnapshot,
    };

    // Helper local: cria/atualiza pastas e linka fotos (NUNCA quebra o fluxo weeklog)
    const attachFolders = async (serviceOrderId: string) => {
      try {
        return await ensureWeekVehicleFoldersAndLinkPhotos(
          po as any,
          userId,
          effective.weekNumber,
          effective.yearReference,
          serviceOrderId,
          isRetificacao, // criar pasta "Week XX — Retificação"
        );
      } catch (foldersErr) {
        console.error("[weeklog][folders] Falha anexar pastas/fotos:", foldersErr);
        return { errors: [foldersErr instanceof Error ? foldersErr.message : String(foldersErr)] };
      }
    };

    // 1) Idempotência: já existe vínculo por serviceOrderId → atualiza a existente
    if (po.serviceOrderId) {
      const existing = await prisma.serviceOrder.findUnique({ where: { id: po.serviceOrderId } });
      if (existing) {
        const updated = await prisma.serviceOrder.update({
          where: { id: po.serviceOrderId },
          data: weeklogData,
        });
        const folders = await attachFolders(updated.id);
        return { weeklog: updated, action: "updated", folders };
      }
    }

    // 2) Idempotência 2: já existe outra entrada WEEKLOG com semana +
    //    (licensePlate OU cliente+vin) — impede duplicação de veículo (REGRA 6).
    //    Inclui SEMANA RETIFICADA WXXA se for o caso.
    const baseFilter: any = {
      workspaceId: po.workspaceId,
      deletedAt: null,
      week: effective.week,
      yearReference: effective.yearReference,
    };
    const vinFilter = po.vin ? { distributionSnapshot: { path: ["operational_document", "base", "vin"], equals: po.vin } } : null;
    const plateFilter = po.licensePlate ? { licensePlate: po.licensePlate } : null;
    const clientFilter = po.clientId
      ? { clientId: po.clientId }
      : po.clientName
        ? { clientName: po.clientName }
        : null;
    const whereClauses: any[] = [];
    if (plateFilter) {
      if (clientFilter) whereClauses.push({ ...baseFilter, ...plateFilter, ...clientFilter });
      whereClauses.push({ ...baseFilter, ...plateFilter });
    }
    if (vinFilter) {
      whereClauses.push({ ...baseFilter, ...vinFilter });
      if (clientFilter) whereClauses.push({ ...baseFilter, ...vinFilter, ...clientFilter });
    }
    // NÃO incluir clientFilter SOZINHO (sem placa / sem VIN): mesmo cliente pode
    // ter vários veículos diferentes na mesma semana, e isso causava duplicação
    // indevida (REGRA 6: "Não permitir duplicação de veículos.").
    const similar = whereClauses.length > 0
      ? await prisma.serviceOrder.findFirst({
          where: { OR: whereClauses },
          orderBy: { createdAt: "desc" },
        })
      : null;

    if (similar) {
      // Garante que o productionOrder aponte para esta weeklog (se ainda não estiver atrelado)
      if (!po.serviceOrderId || po.serviceOrderId !== similar.id) {
        await prisma.productionOrder.update({
          where: { id: po.id },
          data: { serviceOrderId: similar.id },
        });
      }
      const updated = await prisma.serviceOrder.update({
        where: { id: similar.id },
        data: weeklogData,
      });
      const folders = await attachFolders(updated.id);
      return { weeklog: updated, action: "updated", folders };
    }

    // 3) Nenhuma entrada encontrada → cria NOVA entrada WEEKLOG + vincula id
    const created = await prisma.serviceOrder.create({
      data: weeklogData,
    });
    await prisma.productionOrder.update({
      where: { id: po.id },
      data: { serviceOrderId: created.id },
    });
    const folders = await attachFolders(created.id);
    return { weeklog: created, action: "created", folders };
  } catch (err) {
    // NÃO interromper fluxo principal de salvar Produção caso algo falhe no WEEKLOG.
    // Registra e segue (o usuário pode resolver depois manualmente).
    console.error("[weeklog] Falha ao gerar/atualizar entrada automática:", err);
    return { action: "skipped", reason: err instanceof Error ? err.message : String(err) };
  }
}

// GET /api/production-orders
productionOrdersRouter.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const { status, technician_user_id, technicianUserId, clientId, client_id, q, priority } =
      req.query as Record<string, string | undefined>;

    const isTechnicianScope =
      ctx.membershipRole === "technician" && ctx.scope === "workspace";

    const techFilter = isTechnicianScope
      ? ctx.actorUserId
      : (technician_user_id || technicianUserId);

    const clientFilter = clientId || client_id;

    const orders = await prisma.productionOrder.findMany({
      where: {
        workspaceId: ctx.activeWorkspaceId,
        ...(status ? { status } : {}),
        ...(priority ? { priority } : {}),
        ...(techFilter ? { technicianUserId: techFilter } : {}),
        ...(clientFilter ? { clientId: clientFilter } : {}),
        ...(q
          ? {
              OR: [
                { code: { contains: q, mode: "insensitive" } },
                { clientName: { contains: q, mode: "insensitive" } },
                { licensePlate: { contains: q, mode: "insensitive" } },
                { model: { contains: q, mode: "insensitive" } },
                { brand: { contains: q, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      include: {
        photos: true,
        budget: { select: { id: true, code: true } },
        budgetRevision: { select: { id: true, revisionNumber: true, finalTotal: true, currencyCode: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    return res.json(orders.map(mapOrder));
  } catch (error) {
    return next(error);
  }
});

// GET /api/production-orders/:id
productionOrdersRouter.get("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params["id"] as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const order = await prisma.productionOrder.findUnique({
      where: { id },
      include: {
        photos: true,
        budget: true,
        budgetRevision: true,
      },
    });

    if (!order || order.workspaceId !== ctx.activeWorkspaceId) {
      return res.status(404).json({ message: "Ordem de produção não encontrada." });
    }

    assertObjectAccess(ctx, order);

    return res.json(mapOrder(order));
  } catch (error) {
    return next(error);
  }
});

// GET /api/production-orders/:id/timeline — Linha do tempo factual e determinística (Spec006 R02)
productionOrdersRouter.get("/:id/timeline", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params["id"] as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const order = await prisma.productionOrder.findUnique({
      where: { id },
      include: {
        budget: true,
        budgetRevision: true,
        photos: true,
        weeklogEntries: {
          orderBy: { createdAt: "asc" },
        },
        rectificationOriginEntry: true,
      },
    });

    if (!order || order.workspaceId !== ctx.activeWorkspaceId) {
      return res.status(404).json({ message: "Ordem de produção não encontrada." });
    }

    assertObjectAccess(ctx, order);

    type TimelineEventType =
      | "budget_approved"
      | "created"
      | "in_production"
      | "status_changed"
      | "photo_added"
      | "finalized"
      | "weeklog_entry"
      | "rectification_requested"
      | "reopened";

    interface TimelineEvent {
      type: TimelineEventType;
      timestamp: string;
      actorId?: string | null;
      actorName?: string | null;
      fromValue?: string | null;
      toValue?: string | null;
      metadata?: Record<string, any>;
    }

    const events: TimelineEvent[] = [];

    // 1. Fact: budget_approved (se gerado a partir de orçamento)
    if (order.budget) {
      const approvedAt = order.budgetRevision?.approvedAt || order.budget.createdAt;
      events.push({
        type: "budget_approved",
        timestamp: approvedAt instanceof Date ? approvedAt.toISOString() : new Date(approvedAt).toISOString(),
        actorId: null,
        actorName: order.budget.clientName || order.clientName || "Cliente",
        toValue: order.budget.code,
        metadata: {
          budgetCode: order.budget.code,
          budgetId: order.budget.id,
          finalTotal: order.budgetRevision?.finalTotal ? Number(order.budgetRevision.finalTotal) : null,
        },
      });
    }

    // 2. Fact: created
    events.push({
      type: "created",
      timestamp: order.createdAt instanceof Date ? order.createdAt.toISOString() : new Date(order.createdAt).toISOString(),
      actorId: order.createdBy || null,
      actorName: order.technicianName || "Operador",
      toValue: order.status,
      metadata: {
        code: order.code,
        clientId: order.clientId,
        licensePlate: order.licensePlate,
        status: order.status,
      },
    });

    // 3. Fact: in_production (se iniciado ou se o status atual já é in_production)
    if (order.startedAt || order.status === "in_production") {
      events.push({
        type: "in_production",
        timestamp: order.startedAt
          ? (order.startedAt instanceof Date ? order.startedAt.toISOString() : new Date(order.startedAt).toISOString())
          : (order.createdAt instanceof Date ? order.createdAt.toISOString() : new Date(order.createdAt).toISOString()),
        actorId: order.technicianUserId || null,
        actorName: order.technicianName || "Técnico",
        metadata: {
          technicianName: order.technicianName,
        },
      });
    }

    // 4. Fact: stage / status history
    if (Array.isArray(order.stageHistory)) {
      for (const tr of order.stageHistory as any[]) {
        if (tr && tr.changedAt) {
          events.push({
            type: "status_changed",
            timestamp: new Date(tr.changedAt).toISOString(),
            actorId: tr.changedBy || null,
            actorName: tr.changedBy === "system" ? "Sistema" : "Operador",
            fromValue: tr.from,
            toValue: tr.to,
            metadata: {
              from: tr.from,
              to: tr.to,
              reason: tr.reason,
            },
          });
        }
      }
    }

    // 5. Fact: photos
    for (const p of order.photos) {
      events.push({
        type: "photo_added",
        timestamp: p.createdAt instanceof Date ? p.createdAt.toISOString() : new Date(p.createdAt).toISOString(),
        actorId: p.uploadedBy || null,
        actorName: "Técnico / Vistoria",
        toValue: p.category,
        metadata: {
          category: p.category,
          caption: p.caption,
        },
      });
    }

    // 6. Fact: finalized (finishedAt or deliveredAt, if present)
    const finalizedTime = order.finishedAt ?? order.deliveredAt;
    if (finalizedTime) {
      events.push({
        type: "finalized",
        timestamp: finalizedTime instanceof Date ? finalizedTime.toISOString() : new Date(finalizedTime).toISOString(),
        actorId: order.technicianUserId || null,
        actorName: order.technicianName || "Responsável",
        metadata: {
          finishedAt: order.finishedAt ? (order.finishedAt instanceof Date ? order.finishedAt.toISOString() : new Date(order.finishedAt).toISOString()) : null,
          deliveredAt: order.deliveredAt ? (order.deliveredAt instanceof Date ? order.deliveredAt.toISOString() : new Date(order.deliveredAt).toISOString()) : null,
        },
      });
    }

    // 7. Fact: weeklog_entry (associated WeeklogEntry records)
    for (const entry of order.weeklogEntries) {
      events.push({
        type: "weeklog_entry",
        timestamp: entry.createdAt instanceof Date ? entry.createdAt.toISOString() : new Date(entry.createdAt).toISOString(),
        actorId: entry.technicianUserId || null,
        actorName: "Técnico",
        metadata: {
          weeklogEntryId: entry.id,
          weeklogId: entry.weeklogId,
          totalAmount: entry.totalAmount,
          validationStatus: entry.validationStatus,
        },
      });

      if (
        entry.isRectification ||
        entry.rectificationOriginEntryId ||
        entry.validationStatus === "rejected" ||
        entry.validationStatus === "rectification_pending"
      ) {
        const eventTimestamp = entry.rectificationRequestedAt
          ? (entry.rectificationRequestedAt instanceof Date ? entry.rectificationRequestedAt.toISOString() : new Date(entry.rectificationRequestedAt).toISOString())
          : entry.reviewedAt
          ? (entry.reviewedAt instanceof Date ? entry.reviewedAt.toISOString() : new Date(entry.reviewedAt).toISOString())
          : null;

        if (eventTimestamp) {
          events.push({
            type: "rectification_requested",
            timestamp: eventTimestamp,
            actorName: "Avaliador",
            metadata: {
              weeklogEntryId: entry.id,
              isRectification: entry.isRectification,
              rectificationReason: entry.rectificationReason || entry.rejectionReason,
              rectificationRequestedBy: entry.rectificationRequestedBy,
            },
          });
        }
      }
    }

    // 8. Fact: reopened / rectification lineage
    if (order.rectificationOriginId || order.executionSequence > 1) {
      events.push({
        type: "reopened",
        timestamp: order.createdAt instanceof Date ? order.createdAt.toISOString() : new Date(order.createdAt).toISOString(),
        metadata: {
          executionSequence: order.executionSequence,
          rectificationOriginId: order.rectificationOriginId,
        },
      });
    }

    // Deterministic tie-breaker priorities
    const typePriority: Record<TimelineEventType, number> = {
      budget_approved: 0,
      created: 1,
      in_production: 2,
      status_changed: 3,
      photo_added: 4,
      finalized: 5,
      weeklog_entry: 6,
      rectification_requested: 7,
      reopened: 8,
    };

    events.sort((a, b) => {
      const timeDiff = new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
      if (timeDiff !== 0) return timeDiff;
      return (typePriority[a.type] ?? 99) - (typePriority[b.type] ?? 99);
    });

    const formattedEvents = events.map((e, idx) => ({
      id: `${e.type}-${e.timestamp}-${idx}`,
      type: e.type,
      event_type: e.type,
      timestamp: e.timestamp,
      created_at: e.timestamp,
      actorId: e.actorId,
      actor_name: e.actorName || (e.actorId ? `Usuário (${e.actorId.slice(0, 8)})` : "Sistema"),
      from_value: e.fromValue,
      to_value: e.toValue,
      metadata: e.metadata,
    }));

    return res.status(200).json(formattedEvents);
  } catch (error) {
    return next(error);
  }
});

// POST /api/production-orders
productionOrdersRouter.post("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const b = req.body;

    // Normalização de campos vazios para null
    const cleanStr = (v: any) => (typeof v === "string" && v.trim() === "" ? null : v ?? null);
    const rawTech = cleanStr(b.technician_user_id ?? b.technicianUserId);
    const { technicianUserId, technicianName } = await validateTechnicianAssignment(ctx, rawTech);

    // Validação de linhagem de orçamento (production_orders_budget_lineage_check)
    const rawBudgetId = cleanStr(b.budget_id ?? b.budgetId);
    const rawBudgetRevisionId = cleanStr(b.budget_revision_id ?? b.budgetRevisionId);

    let budgetId: string | null = null;
    let budgetRevisionId: string | null = null;

    if (rawBudgetId || rawBudgetRevisionId) {
      if (!rawBudgetId || !rawBudgetRevisionId) {
        return res.status(400).json({
          message:
            "Ambos budgetId e budgetRevisionId devem ser fornecidos para ordens vinculadas a orçamento.",
        });
      }

      const budget = await prisma.budget.findUnique({
        where: { id: rawBudgetId },
      });
      if (!budget || budget.workspaceId !== ctx.activeWorkspaceId) {
        return res.status(404).json({ message: "Orçamento vinculado não encontrado." });
      }

      budgetId = rawBudgetId;
      budgetRevisionId = rawBudgetRevisionId;
    }

    const order = await prisma.productionOrder.create({
      data: {
        workspaceId: ctx.activeWorkspaceId,
        code: b.code || genCode(),
        clientId: b.client_id ?? b.clientId ?? null,
        clientName: b.client_name ?? b.clientName ?? null,
        technicianUserId,
        technicianName: technicianName || b.technician_name || b.technicianName || null,
        platform: b.platform ?? null,
        insurer: b.insurer ?? null,
        licensePlate: b.license_plate ?? b.licensePlate ?? null,
        vin: b.vin ?? null,
        brand: b.brand ?? null,
        model: b.model ?? null,
        color: b.color ?? null,
        notes: b.notes ?? null,
        priority: b.priority ?? "normal",
        status: b.status ?? "new_vehicle",
        commercialStatus: b.commercial_status ?? b.commercialStatus ?? null,
        serviceOrderId: b.service_order_id ?? b.serviceOrderId ?? null,
        operationalSiteKey: b.operational_site_key ?? b.operationalSiteKey ?? null,
        currencyCode: b.currency_code ?? b.currencyCode ?? "EUR",
        performedServices: b.performed_services ?? b.performedServices ?? null,
        budgetId,
        budgetRevisionId,
        dueAt: parseDate(b.due_at ?? b.dueAt),
        startedAt: parseDate(b.started_at ?? b.startedAt),
        finishedAt: parseDate(b.finished_at ?? b.finishedAt),
        deliveredAt: parseDate(b.delivered_at ?? b.deliveredAt),
        createdBy: ctx.actorUserId,
      },
    });

    if (order.technicianUserId && order.technicianUserId !== ctx.actorUserId) {
      const vehInfo = [order.brand, order.model, order.licensePlate].filter(Boolean).join(" ");
      await notifyOrderAssigned(order.technicianUserId, order.code, vehInfo);
    }

    let weeklog: any = undefined;
    if (order.status === "delivered") {
      weeklog = await upsertWeeklogFromProduction(order.id, ctx.actorUserId);
    }

    return res.status(201).json({ ...mapOrder(order), weeklog });
  } catch (error) {
    return next(error);
  }
});

// PATCH /api/production-orders/:id
productionOrdersRouter.patch("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params["id"] as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const existing = await prisma.productionOrder.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== ctx.activeWorkspaceId) {
      return res.status(404).json({ message: "Ordem de produção não encontrada." });
    }

    assertObjectAccess(ctx, existing);

    const b = req.body;
    const data: Record<string, unknown> = {};

    if (b.client_id !== undefined || b.clientId !== undefined) {
      data.clientId = b.client_id ?? b.clientId ?? null;
    }
    if (b.client_name !== undefined || b.clientName !== undefined) {
      data.clientName = b.client_name ?? b.clientName ?? null;
    }

    if (b.technician_user_id !== undefined || b.technicianUserId !== undefined) {
      const rawTech = b.technician_user_id ?? b.technicianUserId;
      const { technicianUserId, technicianName } = await validateTechnicianAssignment(ctx, rawTech);
      data.technicianUserId = technicianUserId;
      data.technicianName = technicianName || b.technician_name || b.technicianName || null;
    } else if (b.technician_name !== undefined || b.technicianName !== undefined) {
      data.technicianName = b.technician_name ?? b.technicianName ?? null;
    }

    if (b.platform !== undefined) data.platform = b.platform || null;
    if (b.insurer !== undefined) data.insurer = b.insurer || null;
    if (b.license_plate !== undefined || b.licensePlate !== undefined) {
      data.licensePlate = b.license_plate ?? b.licensePlate ?? null;
    }
    if (b.vin !== undefined) data.vin = b.vin || null;
    if (b.brand !== undefined) data.brand = b.brand || null;
    if (b.model !== undefined) data.model = b.model || null;
    if (b.color !== undefined) data.color = b.color || null;
    if (b.notes !== undefined) data.notes = b.notes || null;
    if (b.priority !== undefined) data.priority = b.priority;
    if (b.status !== undefined) data.status = b.status;
    if (b.commercial_status !== undefined || b.commercialStatus !== undefined) {
      data.commercialStatus = b.commercial_status ?? b.commercialStatus ?? null;
    }
    if (b.service_order_id !== undefined || b.serviceOrderId !== undefined) {
      data.serviceOrderId = b.service_order_id ?? b.serviceOrderId ?? null;
    }
    if (b.operational_site_key !== undefined || b.operationalSiteKey !== undefined) {
      data.operationalSiteKey = b.operational_site_key ?? b.operationalSiteKey ?? null;
    }
    if (b.currency_code !== undefined || b.currencyCode !== undefined) {
      data.currencyCode = b.currency_code ?? b.currencyCode ?? null;
    }
    if (b.performed_services !== undefined || b.performedServices !== undefined) {
      data.performedServices = b.performed_services ?? b.performedServices ?? null;
    }
    if (b.due_at !== undefined || b.dueAt !== undefined) {
      data.dueAt = parseDate(b.due_at ?? b.dueAt);
    }
    if (b.started_at !== undefined || b.startedAt !== undefined) {
      data.startedAt = parseDate(b.started_at ?? b.startedAt);
    }
    if (b.finished_at !== undefined || b.finishedAt !== undefined) {
      data.finishedAt = parseDate(b.finished_at ?? b.finishedAt);
    }
    if (b.delivered_at !== undefined || b.deliveredAt !== undefined) {
      data.deliveredAt = parseDate(b.delivered_at ?? b.deliveredAt);
    }

    // Helper to get actor display name
    let cachedActorName: string | null = null;
    const getActorName = async () => {
      if (!cachedActorName && ctx.actorUserId) {
        const u = await prisma.user.findUnique({ where: { id: ctx.actorUserId }, select: { fullName: true, email: true } });
        cachedActorName = u?.fullName || u?.email || null;
      }
      return cachedActorName;
    };

    // Delegação canônica de PATCH status="delivered" para finalizeProductionOrder (LEGACY-FINALIZE-01)
    if (b.status === "delivered") {
      const otherData = { ...data };
      delete otherData.status;
      delete otherData.deliveredAt;
      if (Object.keys(otherData).length > 0) {
        await prisma.productionOrder.update({ where: { id }, data: otherData });
      }

      const finalized = await finalizeProductionOrder(ctx, id);

      // Notifica partes interessadas sobre a entrega/finalização
      try {
        const vehInfo = [existing.brand, existing.model, existing.licensePlate].filter(Boolean).join(" ");
        const targetUsers: string[] = [];
        if (existing.technicianUserId && existing.technicianUserId !== ctx.actorUserId) {
          targetUsers.push(existing.technicianUserId);
        }
        if (existing.createdBy && existing.createdBy !== ctx.actorUserId) {
          targetUsers.push(existing.createdBy);
        }
        if (ctx.actorUserId === existing.technicianUserId) {
          const managers = await getWorkspaceManagerUserIds(existing.workspaceId, ctx.actorUserId);
          targetUsers.push(...managers);
        }
        const author = await getActorName();
        await notifyProductionStatusChanged(
          targetUsers,
          existing.code,
          existing.status,
          "delivered",
          vehInfo,
          author,
          existing.id,
        );
      } catch (notifErr) {
        console.error("[productionOrders] Falha ao despachar notificação de finalização:", notifErr);
      }

      return res.json({
        ...mapOrder(finalized.productionOrder),
        weeklog: finalized.weeklog,
        weeklogEntry: finalized.weeklogEntry,
      });
    }

    // Auto-preenchimento de data de entrega se status virou delivered
    if (data.status === "delivered" && !data.deliveredAt && !existing.deliveredAt) {
      data.deliveredAt = new Date();
    }

    if (Object.keys(data).length === 0) {
      return res.status(400).json({ message: "Nenhum campo para atualizar." });
    }

    const order = await prisma.productionOrder.update({ where: { id }, data });
    const vehInfo = [order.brand, order.model, order.licensePlate].filter(Boolean).join(" ");

    if (data.technicianUserId && data.technicianUserId !== existing.technicianUserId && data.technicianUserId !== ctx.actorUserId) {
      await notifyOrderAssigned(data.technicianUserId as string, order.code, vehInfo);
    }

    // 1) Notifica quando houver mudança de status de produção
    if (data.status && data.status !== existing.status) {
      try {
        const targetUsers: string[] = [];
        if (order.technicianUserId && order.technicianUserId !== ctx.actorUserId) {
          targetUsers.push(order.technicianUserId);
        }
        if (order.createdBy && order.createdBy !== ctx.actorUserId) {
          targetUsers.push(order.createdBy);
        }
        if (ctx.actorUserId === order.technicianUserId) {
          const managers = await getWorkspaceManagerUserIds(order.workspaceId, ctx.actorUserId);
          targetUsers.push(...managers);
        }
        const author = await getActorName();
        await notifyProductionStatusChanged(
          targetUsers,
          order.code,
          existing.status,
          data.status as string,
          vehInfo,
          author,
          order.id,
        );
      } catch (statusNotifErr) {
        console.error("[productionOrders] Falha ao notificar alteração de status:", statusNotifErr);
      }
    }

    // 2) Notifica quando observações internas forem adicionadas/atualizadas
    if (data.notes !== undefined && data.notes !== existing.notes && typeof data.notes === "string" && data.notes.trim()) {
      try {
        const newNotes = data.notes.trim();
        const oldNotes = (existing.notes || "").trim();
        const diff = newNotes.startsWith(oldNotes) ? newNotes.slice(oldNotes.length).trim() : newNotes;
        const snippet = (diff || newNotes).slice(0, 140);

        const targetUsers: string[] = [];
        if (order.technicianUserId && order.technicianUserId !== ctx.actorUserId) {
          targetUsers.push(order.technicianUserId);
        }
        if (order.createdBy && order.createdBy !== ctx.actorUserId) {
          targetUsers.push(order.createdBy);
        }
        if (ctx.actorUserId === order.technicianUserId) {
          const managers = await getWorkspaceManagerUserIds(order.workspaceId, ctx.actorUserId);
          targetUsers.push(...managers);
        }
        const author = await getActorName();
        await notifyObservationAdded(
          targetUsers,
          order.code,
          snippet,
          vehInfo,
          author,
          order.id,
        );
      } catch (obsNotifErr) {
        console.error("[productionOrders] Falha ao notificar observação adicionada:", obsNotifErr);
      }
    }

    let weeklog: any = undefined;
    if (order.status === "delivered") {
      weeklog = await upsertWeeklogFromProduction(order.id, ctx.actorUserId);
    }

    return res.json({ ...mapOrder(order), weeklog });
  } catch (error) {
    return next(error);
  }
});

// POST /api/production-orders/:id/finalize
productionOrdersRouter.post("/:id/finalize", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params["id"] as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const existing = await prisma.productionOrder.findUnique({ where: { id } });
    const responsibleClientId = typeof req.body?.responsibleClientId === "string" ? req.body.responsibleClientId : (typeof req.body?.partnerCompanyId === "string" ? req.body.partnerCompanyId : undefined);
    const result = await finalizeProductionOrder(ctx, id, { responsibleClientId });

    if (existing) {
      try {
        const vehInfo = [existing.brand, existing.model, existing.licensePlate].filter(Boolean).join(" ");
        const targetUsers: string[] = [];
        if (existing.technicianUserId && existing.technicianUserId !== ctx.actorUserId) {
          targetUsers.push(existing.technicianUserId);
        }
        if (existing.createdBy && existing.createdBy !== ctx.actorUserId) {
          targetUsers.push(existing.createdBy);
        }
        if (ctx.actorUserId === existing.technicianUserId) {
          const managers = await getWorkspaceManagerUserIds(existing.workspaceId, ctx.actorUserId);
          targetUsers.push(...managers);
        }
        let authorName: string | null = null;
        if (ctx.actorUserId) {
          const u = await prisma.user.findUnique({ where: { id: ctx.actorUserId }, select: { fullName: true, email: true } });
          authorName = u?.fullName || u?.email || null;
        }
        await notifyProductionStatusChanged(
          targetUsers,
          existing.code,
          existing.status,
          "delivered",
          vehInfo,
          authorName,
          existing.id,
        );
      } catch (e) {
        console.error("[productionOrders] Falha notificação finalize:", e);
      }
    }

    return res.status(200).json(result);
  } catch (error) {
    return next(error);
  }
});

// PATCH /api/production-orders/:id/services/:serviceId — Conclui/marca serviço individual da OP

export function generateRecommendedRoute(tasks: Array<{ category?: string; itemDescription?: string; description?: string }>): string[] {
  const route = ['awaiting_start'];
  const cats = (tasks || []).map((t) => (t.category || '').toLowerCase());
  const descs = (tasks || []).map((t) => (t.itemDescription || (t as any).description || '').toLowerCase());
  const combined = [...cats, ...descs].join(' ');

  const hasDiagnosis = combined.includes('diagn') || combined.includes('avalia') || cats.includes('diagnosis');
  const hasAssemblyDisassembly =
    cats.includes('assembly_disassembly') ||
    combined.includes('desmont') ||
    combined.includes('montag') ||
    combined.includes('substitui') ||
    combined.includes('troca') ||
    combined.includes('remplacement') ||
    combined.includes('acesso') ||
    combined.includes('forro');
  const hasPdr = combined.includes('pdr') || combined.includes('granizo') || combined.includes('mossa') || combined.includes('martelinho') || cats.includes('pdr');
  const hasMechanics = combined.includes('mec') || combined.includes('suspens') || combined.includes('freio') || cats.includes('mechanics');
  const hasBodywork = combined.includes('funilar') || combined.includes('estampar') || combined.includes('chapa') || combined.includes('solda') || cats.includes('bodywork');
  const hasPaint = combined.includes('pintur') || combined.includes('verniz') || combined.includes('retoque') || combined.includes('paint') || cats.includes('paint');

  if (hasDiagnosis) route.push('diagnosis');
  if (hasAssemblyDisassembly) route.push('assembly_disassembly');
  if (hasPdr) route.push('pdr');
  if (hasMechanics) route.push('mechanics');
  if (hasBodywork) route.push('bodywork');
  if (hasPaint) {
    route.push('paint_prep');
    route.push('paint');
  }
  if (route.length === 1) {
    route.push('diagnosis', 'assembly_disassembly', 'pdr');
  }
  route.push('inspection');
  route.push('finished');

  return route;
}

productionOrdersRouter.patch('/:id/stage', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params['id'] as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: 'Workspace ativo não definido.' });
    }

    const { stage, reason, technicianUserId, technicianName } = req.body || {};
    if (!stage || typeof stage !== 'string') {
      return res.status(400).json({ message: 'Etapa operacional é obrigatória.' });
    }

    const order = await prisma.productionOrder.findFirst({
      where: { id, workspaceId: ctx.activeWorkspaceId },
      include: { tasks: true, photos: true, budget: true, budgetRevision: true },
    });

    if (!order) {
      return res.status(404).json({ message: 'Ordem de produção não encontrada.' });
    }

    if (order.status === 'delivered' || order.currentStage === 'finished') {
      return res.status(409).json({
        message: 'ORDEM_FINALIZADA: Ordens finalizadas não permitem movimentação operacional reversa. Utilize a retificação da WEEKLOG.',
      });
    }

    if (stage === 'finished') {
      const finalized = await finalizeProductionOrder(ctx, id);
      return res.status(200).json(mapOrder(finalized.productionOrder));
    }

    const isPausing = stage === 'paused';
    const isUnpausing = order.status === 'paused' && stage !== 'paused';

    let nextStatus = order.status;
    let nextStage = stage;
    let pausedReason = order.pausedReason;
    let pausedPrev = order.pausedPreviousStage;

    if (isPausing) {
      nextStatus = 'paused';
      pausedPrev = order.currentStage || 'awaiting_start';
      pausedReason = reason || 'Impedimento operacional registrado.';
    } else if (isUnpausing) {
      nextStatus = 'in_production';
      pausedReason = null;
      pausedPrev = null;
    } else if (stage !== 'awaiting_start' && order.status === 'new_vehicle') {
      nextStatus = 'in_production';
    }

    const currentHistory = Array.isArray(order.stageHistory) ? (order.stageHistory as any[]) : [];
    const transitionRecord = {
      from: order.currentStage || 'awaiting_start',
      to: stage,
      changedBy: ctx.actorUserId || 'system',
      changedAt: new Date().toISOString(),
      reason: reason || null,
    };

    const updated = await prisma.productionOrder.update({
      where: { id },
      data: {
        currentStage: nextStage,
        status: nextStatus,
        pausedReason,
        pausedPreviousStage: pausedPrev,
        startedAt: (nextStatus === 'in_production' && !order.startedAt) ? new Date() : order.startedAt,
        stageHistory: [...currentHistory, transitionRecord],
        ...(technicianUserId !== undefined ? { technicianUserId: technicianUserId || null } : {}),
        ...(technicianName !== undefined ? { technicianName: technicianName || null } : {}),
      },
      include: { tasks: true, photos: true, budget: true, budgetRevision: true },
    });

    return res.status(200).json(mapOrder(updated));
  } catch (error) {
    return next(error);
  }
});

productionOrdersRouter.patch("/:id/services/:serviceId", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params["id"] as string;
    const serviceId = req.params["serviceId"] as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    if (ctx.membershipRole === "client") {
      throw new ForbiddenError("CLIENT_ACCESS_DENIED: Clientes não possuem permissão para executar ou alterar ordens operacionais.");
    }

    const order = await prisma.productionOrder.findUnique({ where: { id } });
    if (!order || order.workspaceId !== ctx.activeWorkspaceId) {
      return res.status(404).json({ message: "Ordem de produção não encontrada." });
    }
    assertObjectAccess(ctx, order);

    const completed = req.body.completed !== undefined ? Boolean(req.body.completed) : true;
    let list = Array.isArray(order.performedServices) ? [...(order.performedServices as any[])] : [];
    let found = false;

    list = list.map((s) => {
      if (s.id === serviceId) {
        found = true;
        return {
          ...s,
          completed,
          status: completed ? "completed" : "pending",
          completedAt: completed ? new Date().toISOString() : null,
          completedBy: completed ? ctx.actorUserId : null,
        };
      }
      return s;
    });

    if (!found) {
      return res.status(404).json({ message: "Serviço não encontrado na ordem de produção." });
    }

    const saved = await prisma.productionOrder.update({
      where: { id },
      data: { performedServices: list },
    });

    return res.json(mapOrder(saved));
  } catch (error) {
    return next(error);
  }
});

// POST /api/production-orders/:id/request-budget-correction — Pausa OP, gera revisão N+1 no orçamento e notifica responsável
productionOrdersRouter.post("/:id/request-budget-correction", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params["id"] as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    if (ctx.membershipRole === "client") {
      throw new ForbiddenError("CLIENT_ACCESS_DENIED: Clientes não possuem permissão para solicitar correção em ordens operacionais.");
    }

    const order = await prisma.productionOrder.findUnique({
      where: { id },
      include: { budget: true },
    });
    if (!order || order.workspaceId !== ctx.activeWorkspaceId) {
      return res.status(404).json({ message: "Ordem de produção não encontrada." });
    }
    assertObjectAccess(ctx, order);

    const reason = String(req.body.reason || "Correção de orçamento solicitada pela produção").trim();

    // 1. Pausa a ordem de produção
    const updatedOrder = await prisma.productionOrder.update({
      where: { id },
      data: {
        status: "paused",
        notes: order.notes ? `${order.notes}\n[PAUSA/CORREÇÃO] ${reason}` : `[PAUSA/CORREÇÃO] ${reason}`,
      },
    });

    // 2. Se houver orçamento vinculado, cria nova revisão de rascunho (N+1) preservando a aprovada
    let nextRevision: any = null;
    let budgetRecord: any = null;
    if (order.budgetId) {
      budgetRecord = await prisma.budget.findUnique({
        where: { id: order.budgetId },
        include: { currentRevision: true, approvedRevision: true },
      });

      if (budgetRecord) {
        // Idempotência: Se o orçamento já possui uma revisão de rascunho aberta para correção, reutiliza sem duplicar
        if (
          budgetRecord.currentRevision &&
          budgetRecord.currentRevision.status === "draft" &&
          budgetRecord.currentRevision.id !== budgetRecord.approvedRevisionId &&
          (budgetRecord.currentRevision.technicalDescription || "").includes("[Revisão gerada por solicitação de correção na produção]")
        ) {
          nextRevision = budgetRecord.currentRevision;
        } else {
          const baseRev = budgetRecord.approvedRevision || budgetRecord.currentRevision;
          if (baseRev) {
            const latestRev = await prisma.budgetRevision.findFirst({
              where: { budgetId: budgetRecord.id },
              orderBy: { revisionNumber: "desc" },
            });
            const nextRevNumber = (latestRev?.revisionNumber ?? 1) + 1;
            nextRevision = await prisma.budgetRevision.create({
              data: {
                budgetId: budgetRecord.id,
                revisionNumber: nextRevNumber,
                status: "draft",
                budgetType: baseRev.budgetType,
                netTotal: baseRev.netTotal,
                interventionTypes: baseRev.interventionTypes,
                currencyCode: baseRev.currencyCode,
                grossTotal: baseRev.grossTotal,
                discountPct: baseRev.discountPct,
                discountTotal: baseRev.discountTotal,
                taxPct: baseRev.taxPct,
                taxTotal: baseRev.taxTotal,
                finalTotal: baseRev.finalTotal,
                parts: baseRev.parts as any,
                services: baseRev.services as any,
                labor: baseRev.labor as any,
                diagnosis: baseRev.diagnosis,
                technicalDescription: `[Revisão gerada por solicitação de correção na produção]: ${reason}`,
                vehicleSnapshot: baseRev.vehicleSnapshot as any,
                clientSnapshot: baseRev.clientSnapshot as any,
                dossierSnapshot: baseRev.dossierSnapshot as any,
                createdById: ctx.actorUserId,
              },
            });
            await prisma.budget.update({
              where: { id: budgetRecord.id },
              data: { currentRevisionId: nextRevision.id },
            });
          }
        }
      }
    }

    // 3. Notificação transacional para o responsável pelo orçamento
    let recipientEmail: string | null = null;
    if (budgetRecord?.createdById) {
      const creator = await prisma.user.findUnique({
        where: { id: budgetRecord.createdById },
        select: { email: true },
      });
      if (creator?.email) recipientEmail = creator.email;
    }

    if (!recipientEmail) {
      const adminMembership = await prisma.membership.findFirst({
        where: {
          workspaceId: order.workspaceId,
          role: { in: ["owner", "admin"] },
        },
        include: { user: { select: { email: true } } },
      });
      recipientEmail = adminMembership?.user?.email ?? null;
    }

    let requesterName = "Equipe de Produção";
    if (ctx.actorUserId) {
      const requester = await prisma.user.findUnique({
        where: { id: ctx.actorUserId },
        select: { fullName: true, email: true },
      });
      if (requester?.fullName) requesterName = requester.fullName;
      else if (requester?.email) requesterName = requester.email;
    }

    let notificationResult: {
      delivered: boolean;
      provider?: string;
      recipient: string | null;
      error?: string | null;
    } = {
      delivered: false,
      recipient: recipientEmail,
    };

    if (recipientEmail) {
      const timestampIso = new Date().toISOString();
      const budgetCode = budgetRecord?.code || "N/A";
      const subject = `[Operix] Demande de correction · Devis ${budgetCode} · OP ${order.code}`;
      const htmlBody = `
        <div style="font-family: sans-serif; font-size: 14px; color: #1e293b; line-height: 1.6;">
          <h2 style="color: #ea580c;">Demande de correction du devis</h2>
          <p>Une anomalie ou modification a été signalée lors de l'exécution en atelier :</p>
          <ul>
            <li><strong>Numéro du devis :</strong> ${budgetCode}</li>
            <li><strong>Ordre de production :</strong> ${order.code}</li>
            <li><strong>Client :</strong> ${order.clientName || budgetRecord?.clientName || "—"}</li>
            <li><strong>Demandeur :</strong> ${requesterName}</li>
            <li><strong>Motif de la correction :</strong> ${reason}</li>
            <li><strong>Nouvelle révision générée :</strong> Révision ${nextRevision?.revisionNumber ?? "N+1"} (ID: ${nextRevision?.id ?? "N/A"})</li>
            <li><strong>Date et heure :</strong> ${timestampIso}</li>
          </ul>
          <p>L'ordre de production a été placé en état <strong>Pausé</strong> en attente de révision du devis.</p>
          <p>Cordialement,<br/>Système Operix</p>
        </div>
      `;
      const textBody = `Demande de correction de devis\nDevis: ${budgetCode}\nOP: ${order.code}\nClient: ${order.clientName || "—"}\nDemandeur: ${requesterName}\nMotif: ${reason}\nNouvelle révision: ${nextRevision?.revisionNumber ?? "N+1"}\nDate: ${timestampIso}\n`;

      const emailRes = await sendEmail({
        to: recipientEmail,
        subject,
        html: htmlBody,
        text: textBody,
      });

      notificationResult = {
        delivered: emailRes.ok,
        provider: emailRes.provider,
        recipient: recipientEmail,
        error: emailRes.ok ? null : (emailRes as any).error,
      };
    } else {
      notificationResult = {
        delivered: false,
        recipient: null,
        error: "Aucun destinataire configuré pour la notification.",
      };
    }

    const targetUserId = budgetRecord?.userId || budgetRecord?.technicianUserId;
    if (targetUserId) {
      await notifyCorrectionRequested(targetUserId, budgetRecord?.code || "N/A", order.code, reason, requesterName);
    }

    return res.json({
      order: mapOrder(updatedOrder),
      nextRevisionId: nextRevision?.id ?? null,
      revision: nextRevision
        ? { id: nextRevision.id, revisionNumber: nextRevision.revisionNumber, status: nextRevision.status }
        : null,
      notification: notificationResult,
      message: "Ordem pausada e nova revisão de orçamento iniciada com sucesso.",
    });
  } catch (error) {
    return next(error);
  }
});

// DELETE /api/production-orders/:id
productionOrdersRouter.delete("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params["id"] as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const existing = await prisma.productionOrder.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== ctx.activeWorkspaceId) {
      return res.status(404).json({ message: "Ordem de produção não encontrada." });
    }

    assertObjectAccess(ctx, existing);

    // Permissão restrita: apenas administradores, owners e platform_admins podem deletar ordens
    if (ctx.membershipRole === "technician" || ctx.membershipRole === "member") {
      throw new ForbiddenError("Permissão insuficiente para excluir ordem de produção.");
    }

    await prisma.productionOrder.delete({ where: { id } });
    return res.json({ deleted: 1 });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/production-orders/:id/tasks
 * Lista todas as tarefas operacionais de chão de fábrica vinculadas à ordem.
 */
productionOrdersRouter.get("/:id/tasks", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const order = await prisma.productionOrder.findFirst({
      where: { id, workspaceId: ctx.activeWorkspaceId },
    });
    if (!order) {
      return res.status(404).json({ message: "Ordem de produção não encontrada." });
    }

    const tasks = await prisma.productionTask.findMany({
      where: { productionOrderId: id, workspaceId: ctx.activeWorkspaceId },
      include: { contributions: true },
      orderBy: { createdAt: "asc" },
    });

    return res.status(200).json({ tasks });
  } catch (error) {
    return next(error);
  }
});

/**
 * PATCH /api/production-orders/:id/tasks/:taskId
 * Apontamento de chão de fábrica pelo técnico ou gestor (progresso, conclusão, fotos).
 */
productionOrdersRouter.patch("/:id/tasks/:taskId", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const taskId = req.params.taskId as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const task = await prisma.productionTask.findFirst({
      where: { id: taskId, productionOrderId: id, workspaceId: ctx.activeWorkspaceId },
    });
    if (!task) {
      return res.status(404).json({ message: "Tarefa de produção não encontrada." });
    }

    const b = req.body || {};
    const data: Record<string, any> = {};

    if (b.status !== undefined) {
      data.status = b.status;
      if (b.status === "in_progress" && !task.startedAt) {
        data.startedAt = new Date();
      } else if (b.status === "completed" && !task.completedAt) {
        data.completedAt = new Date();
      }
    }

    if (b.primary_technician_id !== undefined || b.primaryTechnicianId !== undefined) {
      data.primaryTechnicianId = b.primary_technician_id ?? b.primaryTechnicianId ?? null;
    }
    if (b.completion_notes !== undefined || b.completionNotes !== undefined) {
      data.completionNotes = b.completion_notes ?? b.completionNotes ?? null;
    }
    if (b.after_photo_path !== undefined || b.afterPhotoPath !== undefined) {
      data.afterPhotoPath = b.after_photo_path ?? b.afterPhotoPath ?? null;
    }

    const updated = await prisma.productionTask.update({
      where: { id: taskId },
      data,
      include: { contributions: true },
    });

    return res.status(200).json({ task: updated });
  } catch (error) {
    return next(error);
  }
});

/**
 * PATCH /api/production-orders/:id/tasks/batch
 * Atribuição de técnico por especialidade ou em lote para tarefas operacionais.
 */
productionOrdersRouter.patch("/:id/tasks/batch", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const order = await prisma.productionOrder.findFirst({
      where: { id, workspaceId: ctx.activeWorkspaceId },
    });
    if (!order) {
      return res.status(404).json({ message: "Ordem de produção não encontrada." });
    }

    const { category, primaryTechnicianId } = req.body || {};
    const whereClause: any = { productionOrderId: id, workspaceId: ctx.activeWorkspaceId };
    if (category) {
      whereClause.serviceCategory = category;
    }

    await prisma.productionTask.updateMany({
      where: whereClause,
      data: { primaryTechnicianId: primaryTechnicianId || null },
    });

    const tasks = await prisma.productionTask.findMany({
      where: { productionOrderId: id, workspaceId: ctx.activeWorkspaceId },
      include: { contributions: true },
      orderBy: { createdAt: "asc" },
    });

    return res.status(200).json({ tasks });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/production-orders/:id/inspection
 * Recupera o mapeamento visual do veículo e checklist de entrada vinculado à ordem.
 */
productionOrdersRouter.get("/:id/inspection", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const order = await prisma.productionOrder.findFirst({
      where: { id, workspaceId: ctx.activeWorkspaceId },
    });
    if (!order) {
      return res.status(404).json({ message: "Ordem de produção não encontrada." });
    }

    // Busca inspeção vinculada diretamente à ordem ou ao orçamento de origem
    let inspection = await prisma.vehicleInspection.findFirst({
      where: { productionOrderId: id, workspaceId: ctx.activeWorkspaceId },
      include: { damagePoints: true },
    });

    if (!inspection && order.budgetId) {
      inspection = await prisma.vehicleInspection.findFirst({
        where: { budgetId: order.budgetId, workspaceId: ctx.activeWorkspaceId },
        include: { damagePoints: true },
      });
    }

    if (inspection && Array.isArray(inspection.damagePoints)) {
      const resolvedPoints = await Promise.all(
        inspection.damagePoints.map(async (dp) => {
          let resolvedPhoto = dp.photoStoragePath;
          if (resolvedPhoto && !resolvedPhoto.startsWith("http") && !resolvedPhoto.startsWith("blob:") && !resolvedPhoto.startsWith("data:")) {
            try {
              resolvedPhoto = await getPresignedDownloadUrl("production-photos", resolvedPhoto, 3600);
            } catch (err) {
              console.warn("Falha ao gerar presigned url para dano:", err);
            }
          }
          return {
            ...dp,
            photoStoragePath: resolvedPhoto,
          };
        })
      );
      return res.status(200).json({ inspection: { ...inspection, damagePoints: resolvedPoints } });
    }

    return res.status(200).json({ inspection: inspection || null });
  } catch (error) {
    return next(error);
  }
});

/**
 * PUT /api/production-orders/:id/inspection
 * Atualiza ou registra os pontos do blueprint da ordem de produção.
 */
productionOrdersRouter.put("/:id/inspection", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const ctx = req.ctx;
    if (!ctx?.activeWorkspaceId) {
      return res.status(403).json({ message: "Workspace ativo não definido." });
    }

    const order = await prisma.productionOrder.findFirst({
      where: { id, workspaceId: ctx.activeWorkspaceId },
    });
    if (!order) {
      return res.status(404).json({ message: "Ordem de produção não encontrada." });
    }

    const b = req.body || {};
    const damagePoints = Array.isArray(b.damage_points || b.damagePoints)
      ? (b.damage_points || b.damagePoints)
      : [];

    const inspection = await prisma.$transaction(async (tx) => {
      let existing = await tx.vehicleInspection.findFirst({
        where: { productionOrderId: id, workspaceId: ctx.activeWorkspaceId },
      });

      if (!existing && order.budgetId) {
        existing = await tx.vehicleInspection.findFirst({
          where: { budgetId: order.budgetId, workspaceId: ctx.activeWorkspaceId },
        });
      }

      if (!existing) {
        existing = await tx.vehicleInspection.create({
          data: {
            workspaceId: ctx.activeWorkspaceId!,
            productionOrderId: id,
            budgetId: order.budgetId || null,
            acknowledgedPreExisting: Boolean(b.acknowledged_pre_existing ?? b.acknowledgedPreExisting),
            clientSignedAt: b.client_signed_at ? new Date(b.client_signed_at) : null,
            signatureStoragePath: b.signature_storage_path ?? null,
            notes: b.notes ?? null,
          },
        });
      } else {
        existing = await tx.vehicleInspection.update({
          where: { id: existing.id },
          data: {
            productionOrderId: id,
            acknowledgedPreExisting: b.acknowledged_pre_existing !== undefined ? Boolean(b.acknowledged_pre_existing) : existing.acknowledgedPreExisting,
            clientSignedAt: b.client_signed_at ? new Date(b.client_signed_at) : existing.clientSignedAt,
            signatureStoragePath: b.signature_storage_path !== undefined ? b.signature_storage_path : existing.signatureStoragePath,
            notes: b.notes !== undefined ? b.notes : existing.notes,
          },
        });
        await tx.vehicleDamagePoint.deleteMany({
          where: { inspectionId: existing.id, workspaceId: ctx.activeWorkspaceId },
        });
      }

      for (const pt of damagePoints) {
        await tx.vehicleDamagePoint.create({
          data: {
            inspectionId: existing.id,
            workspaceId: ctx.activeWorkspaceId!,
            view: String(pt.view || "top"),
            coordX: new Prisma.Decimal(pt.coord_x ?? pt.coordX ?? 0),
            coordY: new Prisma.Decimal(pt.coord_y ?? pt.coordY ?? 0),
            carPartCode: String(pt.car_part_code ?? pt.carPartCode ?? "general"),
            damageType: String(pt.damage_type ?? pt.damageType ?? "dent"),
            dentCount: pt.dent_count != null ? Number(pt.dent_count) : (pt.dentCount != null ? Number(pt.dentCount) : null),
            contracted: pt.contracted !== undefined ? Boolean(pt.contracted) : true,
            estimatedAmount: pt.estimated_amount != null ? new Prisma.Decimal(pt.estimated_amount) : (pt.estimatedAmount != null ? new Prisma.Decimal(pt.estimatedAmount) : null),
            photoStoragePath: pt.photo_storage_path ?? pt.photoStoragePath ?? null,
            notes: pt.notes ?? null,
          },
        });
      }

      return await tx.vehicleInspection.findUnique({
        where: { id: existing.id },
        include: { damagePoints: true },
      });
    });

    return res.status(200).json({ inspection });
  } catch (error) {
    return next(error);
  }
});

