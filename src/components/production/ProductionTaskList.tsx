import { useState, useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Wrench,
  Play,
  CheckCheck,
  Eye,
  User,
  Users,
  Loader2,
} from "lucide-react";
import { VehicleBlueprint5Views, type DamagePointData } from "./VehicleBlueprint5Views";
import { apiRequest } from "@/lib/api";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { usePeople } from "@/hooks/usePeople";

export interface ProductionTaskItem {
  id: string;
  productionOrderId: string;
  workspaceId: string;
  serviceCategory: string; // pdr, assembly_disassembly, paint, bodywork
  carPartCode: string;
  description: string;
  commercialAmount: string | number;
  currencyCode: string;
  status: "pending" | "in_progress" | "completed" | "blocked";
  primaryTechnicianId?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  completionNotes?: string | null;
  afterPhotoPath?: string | null;
}

interface ProductionTaskListProps {
  orderId: string;
  tasks: ProductionTaskItem[];
  inspectionDamagePoints?: DamagePointData[];
  onTaskUpdated?: () => void;
  canEdit?: boolean;
}

const CATEGORY_META: Record<string, { label: string; color: string }> = {
  pdr: { label: "Martelinho (PDR)", color: "bg-blue-500/10 text-blue-600 border-blue-500/20" },
  assembly_disassembly: { label: "Montagem / Desmontagem", color: "bg-amber-500/10 text-amber-600 border-amber-500/20" },
  paint: { label: "Pintura", color: "bg-purple-500/10 text-purple-600 border-purple-500/20" },
  bodywork: { label: "Funilaria", color: "bg-orange-500/10 text-orange-600 border-orange-500/20" },
};

export function ProductionTaskList({
  orderId,
  tasks,
  inspectionDamagePoints = [],
  onTaskUpdated,
  canEdit = true,
}: ProductionTaskListProps) {
  const [showBlueprint, setShowBlueprint] = useState(false);
  const [loadingTaskId, setLoadingTaskId] = useState<string | null>(null);
  const [batchAssigningCat, setBatchAssigningCat] = useState<string | null>(null);

  const { data: peopleList = [] } = usePeople({ status: "active" });
  const collaborators = useMemo(() => {
    return (peopleList || [])
      .filter((p) => p.status === "active")
      .map((p) => ({
        id: p.id,
        name: p.full_name || (p as any).name || "Sem nome",
        full_name: p.full_name || (p as any).name || "Sem nome",
      }));
  }, [peopleList]);

  const handleIndividualAssign = async (taskId: string, primaryTechnicianId: string) => {
    try {
      setLoadingTaskId(taskId);
      await apiRequest(`/production-orders/${orderId}/tasks/${taskId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          primaryTechnicianId: primaryTechnicianId === "unassigned" ? null : primaryTechnicianId,
        }),
      });
      toast.success("Técnico da tarefa atualizado com sucesso!");
      onTaskUpdated?.();
    } catch (err: any) {
      toast.error(err?.message || "Falha ao atribuir técnico à tarefa.");
    } finally {
      setLoadingTaskId(null);
    }
  };

  const handleUpdateStatus = async (taskId: string, newStatus: ProductionTaskItem["status"]) => {
    try {
      setLoadingTaskId(taskId);
      await apiRequest(`/production-orders/${orderId}/tasks/${taskId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus }),
      });
      toast.success(
        newStatus === "in_progress"
          ? "Serviço iniciado."
          : newStatus === "completed"
          ? "Serviço marcado como concluído!"
          : "Status atualizado."
      );
      onTaskUpdated?.();
    } catch (err: any) {
      toast.error(err?.message || "Falha ao atualizar tarefa.");
    } finally {
      setLoadingTaskId(null);
    }
  };

  const handleBatchAssign = async (category: string, primaryTechnicianId: string) => {
    try {
      setBatchAssigningCat(category);
      await apiRequest(`/production-orders/${orderId}/tasks/batch`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category,
          primaryTechnicianId: primaryTechnicianId === "unassigned" ? null : primaryTechnicianId,
        }),
      });
      toast.success("Técnico atribuído com sucesso para todas as tarefas desta especialidade!");
      onTaskUpdated?.();
    } catch (err: any) {
      toast.error(err?.message || "Falha ao atribuir técnico em lote.");
    } finally {
      setBatchAssigningCat(null);
    }
  };

  const completedCount = tasks.filter((t) => t.status === "completed").length;
  const progressPct = tasks.length > 0 ? Math.round((completedCount / tasks.length) * 100) : 0;

  // Agrupamento por especialidade para atribuição em lote (Requisito Alex)
  const groupedTasks = useMemo(() => {
    const groups: Record<string, ProductionTaskItem[]> = {};
    tasks.forEach((t) => {
      const cat = t.serviceCategory || "pdr";
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push(t);
    });
    return groups;
  }, [tasks]);

  return (
    <div className="flex flex-col gap-4">
      {/* Cabeçalho Operacional da Ficha Técnica */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/20 p-4">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Wrench className="h-4 w-4 text-primary" />
            <span className="font-semibold text-sm">Ficha Técnica Operacional do Técnico</span>
            <Badge variant="outline" className="text-xs">
              {completedCount} de {tasks.length} concluídos ({progressPct}%)
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            Acompanhamento de chão de fábrica por componente e apontamento de execução em tempo real.
          </p>
        </div>

        {inspectionDamagePoints.length > 0 && (
          <Button
            size="sm"
            variant={showBlueprint ? "default" : "outline"}
            className="gap-1.5 text-xs"
            onClick={() => setShowBlueprint(!showBlueprint)}
          >
            <Eye className="h-3.5 w-3.5" />
            {showBlueprint ? "Ocultar Blueprint 5 Vistas" : "Ver Blueprint de Danos do Orçamento"}
          </Button>
        )}
      </div>

      {/* Blueprint Visual Sob Demanda */}
      {showBlueprint && inspectionDamagePoints.length > 0 && (
        <div className="rounded-xl border border-primary/20 bg-primary/5 p-4 w-full min-w-0 max-w-full overflow-hidden">
          <div className="mb-3 flex items-center justify-between">
            <span className="text-xs font-semibold text-primary">
              Mapa de Danos do Veículo (Somente Leitura para Orientação Técnica)
            </span>
            <Badge variant="secondary" className="text-[11px]">
              {inspectionDamagePoints.length} pontos mapeados
            </Badge>
          </div>
          <VehicleBlueprint5Views damagePoints={inspectionDamagePoints} readOnly />
        </div>
      )}

      {/* Lista de Tarefas Agrupadas por Especialidade */}
      {tasks.length === 0 ? (
        <div className="flex min-h-[140px] flex-col items-center justify-center rounded-xl border border-dashed p-6 text-center text-xs text-muted-foreground">
          <Wrench className="mb-2 h-6 w-6 text-muted-foreground/60" />
          <span>Nenhuma intervenção estruturada cadastrada para esta ordem de produção.</span>
        </div>
      ) : (
        <div className="space-y-6">
          {Object.entries(groupedTasks).map(([catKey, catTasks]) => {
            const meta = CATEGORY_META[catKey] || {
              label: catKey,
              color: "bg-muted text-muted-foreground",
            };
            const catCompleted = catTasks.filter((t) => t.status === "completed").length;
            const isBatchLoading = batchAssigningCat === catKey;

            // Identifica se todos compartilham o mesmo técnico
            const commonTechId = catTasks.every((t) => t.primaryTechnicianId === catTasks[0]?.primaryTechnicianId)
              ? catTasks[0]?.primaryTechnicianId || "unassigned"
              : "unassigned";

            return (
              <div key={catKey} className="rounded-xl border border-border/60 bg-card/60 p-4 space-y-3">
                {/* Cabeçalho da Especialidade com Atribuição em Lote */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b pb-3">
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className={cn("text-xs font-semibold px-2.5 py-0.5 border", meta.color)}>
                      {meta.label}
                    </Badge>
                    <span className="text-xs text-muted-foreground">
                      {catCompleted} de {catTasks.length} concluídos
                    </span>
                  </div>

                  {canEdit && collaborators.length > 0 && (
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-muted-foreground whitespace-nowrap flex items-center gap-1">
                        <Users className="h-3.5 w-3.5 text-primary" />
                        Atribuir especialidade:
                      </span>
                      <Select
                        disabled={isBatchLoading}
                        value={commonTechId}
                        onValueChange={(val) => handleBatchAssign(catKey, val)}
                      >
                        <SelectTrigger className="h-8 text-xs w-[180px]">
                          {isBatchLoading ? (
                            <div className="flex items-center gap-1.5 text-muted-foreground">
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              <span>Salvando...</span>
                            </div>
                          ) : (
                            <SelectValue placeholder="Selecionar Técnico" />
                          )}
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="unassigned">Sem técnico fixo</SelectItem>
                          {collaborators.map((c) => (
                            <SelectItem key={c.id} value={c.id}>
                              {c.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </div>

                {/* Cards das tarefas individuais da especialidade */}
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {catTasks.map((task) => {
                    const isCompleted = task.status === "completed";
                    const isInProgress = task.status === "in_progress";
                    const isLoading = loadingTaskId === task.id;
                    const assignedCollab = collaborators.find((c) => c.id === task.primaryTechnicianId);

                    return (
                      <Card
                        key={task.id}
                        className={cn(
                          "transition-all",
                          isCompleted && "border-emerald-500/40 bg-emerald-500/5",
                          isInProgress && "border-blue-500/50 bg-blue-500/5"
                        )}
                      >
                        <CardHeader className="flex flex-row items-start justify-between space-y-0 p-3 pb-2">
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-sm">{task.description}</span>
                            </div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs text-muted-foreground">
                                Peça: <strong className="text-foreground">{task.carPartCode}</strong>
                              </span>
                              {canEdit && collaborators.length > 0 ? (
                                <Select
                                  value={task.primaryTechnicianId || "unassigned"}
                                  onValueChange={(val) => handleIndividualAssign(task.id, val)}
                                  disabled={loadingTaskId === task.id}
                                >
                                  <SelectTrigger className="h-6 text-[11px] px-2 py-0 min-w-[130px] max-w-[180px] bg-primary/5 border-primary/20">
                                    <SelectValue placeholder="Atribuir técnico">
                                      {assignedCollab ? (
                                        <span className="flex items-center gap-1 truncate text-primary font-medium">
                                          <User className="h-3 w-3 shrink-0" />
                                          <span className="truncate">{assignedCollab.name}</span>
                                        </span>
                                      ) : (
                                        <span className="text-muted-foreground flex items-center gap-1">
                                          <User className="h-3 w-3 shrink-0" />
                                          Sem técnico
                                        </span>
                                      )}
                                    </SelectValue>
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="unassigned">— Sem técnico —</SelectItem>
                                    {collaborators.map((c) => (
                                      <SelectItem key={c.id} value={c.id}>
                                        {c.name}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              ) : assignedCollab ? (
                                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-primary bg-primary/10 px-2 py-0.5 rounded-full">
                                  <User className="h-3 w-3" />
                                  {assignedCollab.name}
                                </span>
                              ) : null}
                            </div>
                          </div>

                          <Badge
                            variant="outline"
                            className={cn(
                              "text-xs capitalize",
                              isCompleted && "bg-emerald-500 text-white border-transparent",
                              isInProgress && "bg-blue-600 text-white border-transparent",
                              task.status === "blocked" && "bg-amber-500 text-white border-transparent"
                            )}
                          >
                            {isCompleted
                              ? "Concluído"
                              : isInProgress
                              ? "Em Andamento"
                              : task.status === "blocked"
                              ? "Impedimento / Pausado"
                              : "Pendente"}
                          </Badge>
                        </CardHeader>

                        <CardContent className="p-3 pt-1">
                          <div className="flex items-center justify-between border-t pt-2 text-xs text-muted-foreground">
                            <span>
                              Valor Comercial:{" "}
                              <strong className="text-foreground">
                                {Number(task.commercialAmount).toFixed(2)} {task.currencyCode}
                              </strong>
                            </span>

                            {/* Ações do Técnico no Chão de Fábrica */}
                            {canEdit && (
                              <div className="flex items-center gap-1.5">
                                {!isCompleted && !isInProgress && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    className="h-7 gap-1 px-2 text-xs"
                                    disabled={isLoading}
                                    onClick={() => handleUpdateStatus(task.id, "in_progress")}
                                  >
                                    <Play className="h-3 w-3 text-blue-500" />
                                    Iniciar
                                  </Button>
                                )}

                                {isInProgress && (
                                  <Button
                                    size="sm"
                                    className="h-7 gap-1 bg-emerald-600 px-2 text-xs hover:bg-emerald-700 text-white"
                                    disabled={isLoading}
                                    onClick={() => handleUpdateStatus(task.id, "completed")}
                                  >
                                    <CheckCheck className="h-3 w-3" />
                                    Concluir
                                  </Button>
                                )}

                                {isCompleted && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                                    disabled={isLoading}
                                    onClick={() => handleUpdateStatus(task.id, "in_progress")}
                                  >
                                    Reabrir
                                  </Button>
                                )}
                              </div>
                            )}
                          </div>
                        </CardContent>
                      </Card>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
