import { z } from "zod"
import { Form } from "@/components/forms/Form"
import { Button } from "@/components/ui/button"
import { FieldGroup } from "@/components/ui/field"
import { useAppForm } from "@/hooks/form"
import { useCreateActivityType } from "@/data/activity-type-mutations"
import type { ActivityTypeRow } from "@knight-os/data/schema"
import type { TypeColor } from "../activity-types"
import { colorSchema } from "../areas"
import { ColorPicker } from "./ColorPicker"
import { uuidV7 } from "@knight-os/data/domain"
import { getUserFacingErrorMessage } from "@/lib/errors"
import { OFFLINE_ACTION_MESSAGE, useIsOffline } from "@/data/connection"

const newTypeSchema = z.object({
  name: z.string().trim().min(1, "Give the type a name."),
  color: colorSchema,
})

function NewTypeForm({
  workspaceSlug,
  parent,
  onCreated,
  onCancel,
}: {
  workspaceSlug: string
  parent?: { id: string; color: TypeColor; icon: string | null }
  onCreated: (type: ActivityTypeRow) => void
  onCancel: () => void
}) {
  const createType = useCreateActivityType(workspaceSlug)
  const offline = useIsOffline()
  const form = useAppForm({
    defaultValues: {
      name: "",
      color: parent?.color ?? "chart-1",
    },
    validators: {
      onSubmit: newTypeSchema,
      onSubmitAsync: async ({ value }) => {
        try {
          onCreated(
            await createType.mutateAsync({
              id: uuidV7(),
              ...newTypeSchema.parse(value),
              parentId: parent?.id ?? null,
              icon: parent?.icon ?? null,
            })
          )
        } catch (error) {
          return { form: getUserFacingErrorMessage(error) }
        }
        return null
      },
    },
  })

  return (
    <Form onSubmit={() => void form.handleSubmit()}>
      <FieldGroup className="gap-3">
        <form.AppForm>
          <form.FormError />
        </form.AppForm>
        <form.AppField name="name">
          {(field) => (
            <field.TextInput
              label="Type name"
              placeholder="Book, Recipe, Trip…"
              autoFocus
              required
            />
          )}
        </form.AppField>
        <form.Field name="color">
          {(field) => (
            <ColorPicker
              value={field.state.value}
              onChange={field.handleChange}
            />
          )}
        </form.Field>
        <p className="text-xs text-muted-foreground">
          Add its fields and status names in Settings.
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onCancel}>
            Back
          </Button>
          <form.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <Button
                type="submit"
                disabled={isSubmitting || offline}
                title={offline ? OFFLINE_ACTION_MESSAGE : undefined}
              >
                Create type
              </Button>
            )}
          </form.Subscribe>
        </div>
      </FieldGroup>
    </Form>
  )
}

export { NewTypeForm }
