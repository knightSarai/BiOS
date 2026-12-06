import { z } from "zod";
import {
  deleteActivity,
  deleteActivityField,
  deleteActivityType,
  deleteArea,
  deleteDocument,
  deleteFolder,
  deleteGoal,
  getFieldUsage,
  hydrateActivity,
  restoreActivity,
  restoreDocument,
  restoreFolder,
  restoreGoal,
  ROOT_FOLDER_ID,
  subtypeIds,
} from "@knight-os/data";
import type { McpServerContext } from "../context";
import type { ToolRegistrar } from "../define-tool";
import { McpToolError } from "../errors";
import { activitySummary, loadDirectory } from "../format";
import {
  assertActivityTreeInScope,
  assertAllAreas,
  assertCanManageSchema,
  assertFolderTreeInScope,
  assertGoalsAllowed,
  isAllAreas,
  loadNotebookScope,
} from "../policy";
import {
  loadSchemaLookups,
  resolveActivity,
  resolveActivityField,
  resolveActivityType,
  resolveArea,
  resolveDeletedActivity,
  resolveDocument,
  resolveFolder,
  resolveGoal,
} from "../resolvers";
import { confirmShape, ref } from "../shapes";
import { documentOut, reloadDocument } from "./notebook";
import { goalOut } from "./workspace";

const TRASH_KINDS = ["activity", "goal", "document", "folder"] as const;

type TrashKind = (typeof TRASH_KINDS)[number];

const notInBin = (kind: TrashKind) =>
  new McpToolError(
    `${kind.toUpperCase()}_NOT_FOUND`,
    `No deleted ${kind} has that id.`,
    {
      nextStep: "Pass the id returned when it was deleted.",
    },
  );

const trash = async (
  ctx: McpServerContext,
  kind: TrashKind,
  itemRef: string,
) => {
  const uc = ctx.useCaseContext;
  switch (kind) {
    case "activity": {
      const activity = await resolveActivity(ctx, itemRef);
      await assertActivityTreeInScope(ctx, activity.id);
      await deleteActivity(uc, { id: activity.id });
      return { deleted: activity.id, title: activity.title };
    }
    case "goal": {
      const goal = await resolveGoal(ctx, itemRef);
      await deleteGoal(uc, { id: goal.id });
      return { deleted: goal.id, title: goal.title };
    }
    case "document": {
      const document = await resolveDocument(ctx, itemRef);
      await deleteDocument(uc, { id: document.id });
      return { deleted: document.id, title: document.title };
    }
    case "folder": {
      const notebook = await loadNotebookScope(ctx);
      const folder = await resolveFolder(ctx, itemRef, notebook);
      if (folder.id === ROOT_FOLDER_ID) {
        throw new McpToolError(
          "INVALID_REQUEST",
          "The top of the notebook can't be deleted.",
        );
      }
      await assertFolderTreeInScope(ctx, notebook, folder.id);
      await deleteFolder(uc, { id: folder.id });
      return { deleted: folder.id, title: folder.name };
    }
  }
};

const untrash = async (ctx: McpServerContext, kind: TrashKind, id: string) => {
  const uc = ctx.useCaseContext;
  switch (kind) {
    case "activity": {
      await resolveDeletedActivity(ctx, id);
      const restored = await restoreActivity(uc, { id });
      const row = restored
        ? await hydrateActivity(uc.repos, await uc.repos.activities.byId(id))
        : null;
      if (!row) throw notInBin(kind);
      const directory = await loadDirectory(ctx, await loadSchemaLookups(ctx));
      return { restored: true, activity: activitySummary(ctx, directory, row) };
    }
    case "goal": {
      assertGoalsAllowed(ctx.scope);
      if (!(await restoreGoal(uc, { id }))) throw notInBin(kind);
      const goal = await uc.repos.goals.byId(id);
      return { restored: true, goal: goal ? goalOut(ctx, goal) : null };
    }
    case "document": {
      const deleted = await uc.repos.documents.byIdIncludingDeleted(id);
      const notebook = await loadNotebookScope(ctx);
      if (!deleted || !notebook.canPlaceIn(deleted.folderId))
        throw notInBin(kind);
      if (!(await restoreDocument(uc, { id }))) throw notInBin(kind);
      return {
        restored: true,
        document: documentOut(ctx, await reloadDocument(ctx, id), notebook),
      };
    }
    case "folder": {
      const deleted = await uc.repos.folders.byIdIncludingDeleted(id);
      const notebook = await loadNotebookScope(ctx);
      if (!deleted || !notebook.canPlaceIn(deleted.parentId))
        throw notInBin(kind);
      if (!(await restoreFolder(uc, { id }))) throw notInBin(kind);
      const folder = await uc.repos.folders.byId(id);
      return {
        restored: true,
        folder: folder && {
          id: folder.id,
          name: folder.name,
          parentId: folder.parentId,
        },
      };
    }
  }
};

const PERMANENT_KINDS = ["area", "activity_type", "activity_field"] as const;

type PermanentKind = (typeof PERMANENT_KINDS)[number];

type DeleteInput = {
  kind: PermanentKind;
  ref: string;
  intoArea?: string;
  confirm?: boolean;
};

const confirmationNeeded = (
  what: string,
  impact: Record<string, unknown>,
  consequence: string,
) =>
  new McpToolError(
    "CONFIRMATION_REQUIRED",
    `Deleting ${what} can't be undone.`,
    {
      nextStep: `Tell the user: ${consequence} Call again with confirm: true only if they agree.`,
      details: { impact },
    },
  );

const deletePermanently = async (ctx: McpServerContext, input: DeleteInput) => {
  const uc = ctx.useCaseContext;
  switch (input.kind) {
    case "area": {
      assertAllAreas(ctx.scope);
      if (!input.intoArea) {
        throw new McpToolError(
          "INVALID_ARGUMENTS",
          "Deleting an area needs intoArea.",
          {
            nextStep:
              "Ask the user which area its activities and documents should move into.",
          },
        );
      }
      const [area, into] = await Promise.all([
        resolveArea(ctx, input.ref),
        resolveArea(ctx, input.intoArea),
      ]);
      if (!input.confirm) {
        const activities = (await uc.repos.activities.list({ areaId: area.id }))
          .length;
        throw confirmationNeeded(
          area.name,
          { activities, into: into.name },
          `${activities} ${activities === 1 ? "activity" : "activities"} will move to ${into.name}.`,
        );
      }
      const result = await deleteArea(uc, { id: area.id, intoAreaId: into.id });
      return {
        deleted: area.id,
        name: area.name,
        movedActivities: result.moved,
        into: result.into.name,
      };
    }
    case "activity_type": {
      assertCanManageSchema(ctx.scope);
      const lookups = await loadSchemaLookups(ctx);
      const type = await resolveActivityType(ctx, input.ref, lookups);
      if (!input.confirm) {
        const activityCount = await uc.repos.activities.countByType(type.id);
        throw confirmationNeeded(
          `the ${type.name} type`,
          {
            activityCount,
            subtypes: subtypeIds(lookups.types, type.id).length,
          },
          `${activityCount} ${activityCount === 1 ? "activity uses" : "activities use"} ${type.name} and will become untyped.`,
        );
      }
      await deleteActivityType(uc, { id: type.id });
      return { deleted: type.id, name: type.name };
    }
    case "activity_field": {
      assertCanManageSchema(ctx.scope);
      const field = await resolveActivityField(ctx, input.ref);
      if (!input.confirm) {
        const usage = (await getFieldUsage(uc))[field.id];
        const valueCount = usage?.valueCount ?? 0;
        throw confirmationNeeded(
          `the ${field.name} field`,
          { valueCount, types: usage?.typeIds.length ?? 0 },
          `${valueCount} stored ${field.name} values will be lost.`,
        );
      }
      await deleteActivityField(uc, { fieldId: field.id });
      return { deleted: field.id, name: field.name };
    }
  }
};

export const registerTrashTools = (register: ToolRegistrar) => {
  register({
    name: "delete_permanently",
    title: "Delete permanently",
    description:
      "Permanently delete an area (its activities and documents move to intoArea), an activity type (its activities become untyped) or a custom field with its values. Without confirm: true it reports the impact.",
    access: "destructive",
    domain: "trash",
    available: (ctx) => isAllAreas(ctx.scope) || ctx.scope.manageSchema,
    input: {
      kind: z.enum(PERMANENT_KINDS),
      ref,
      intoArea: ref.optional(),
      ...confirmShape,
    },
    run: (args, ctx) => deletePermanently(ctx, args),
  });

  register({
    name: "trash_item",
    title: "Trash or restore item",
    description:
      "Move an activity (with sub-activities), goal, document or folder to the bin, or restore it by id.",
    access: "write",
    domain: "trash",
    input: {
      kind: z.enum(TRASH_KINDS),
      ref: ref.describe("restore: the deleted id."),
      action: z.enum(["delete", "restore"]),
    },
    run: async (args, ctx) =>
      args.action === "delete"
        ? {
            ...(await trash(ctx, args.kind, args.ref)),
            kind: args.kind,
            undo: "trash_item restore",
          }
        : untrash(ctx, args.kind, args.ref.trim()),
  });
};
