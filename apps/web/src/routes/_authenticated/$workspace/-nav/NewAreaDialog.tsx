import { useAtom } from "jotai"
import { toast } from "sonner"
import { z } from "zod"
import {
  AREA_KEY_PATTERN,
  areaKeyFromName,
  colorSchema,
  type AreaColor,
} from "@/activities/areas"
import { ColorPicker } from "@/activities/components/ColorPicker"
import { Form } from "@/components/forms/Form"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { useAppForm } from "@/hooks/form"
import { useCreateArea } from "@/data/activity-mutations"
import { newAreaDialogOpenAtom } from "./atoms"
import { uuidV7 } from "@knight-os/data/domain"
import { getUserFacingErrorMessage } from "@/lib/errors"

const newAreaSchema = z.object({
  name: z.string().trim().min(1, "Give the area a name."),
  key: z
    .string()
    .trim()
    .toUpperCase()
    .regex(AREA_KEY_PATTERN, "Use 2 to 5 letters, like HLT."),
  color: colorSchema,
})

type NewAreaDialogProps = {
  workspaceSlug: string
}

function NewAreaDialog({ workspaceSlug }: NewAreaDialogProps) {
  const [open, setOpen] = useAtom(newAreaDialogOpenAtom)
  const createArea = useCreateArea(workspaceSlug)

  const form = useAppForm({
    defaultValues: {
      name: "",
      key: "",
      color: "chart-2" as AreaColor,
    },
    validators: {
      onChange: newAreaSchema,
      onSubmitAsync: async ({ value }) => {
        try {
          await createArea.mutateAsync({
            id: uuidV7(),
            ...newAreaSchema.parse(value),
          })
        } catch (error) {
          return { form: getUserFacingErrorMessage(error) }
        }
        return null
      },
    },
    onSubmit: ({ value }) => {
      toast.success(`${value.name.trim()} created`)
      form.reset()
      setOpen(false)
    },
  })

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New area</DialogTitle>
          <DialogDescription>
            A broad part of life, such as Health or Career. Its key starts the
            ID of every activity in it, like HLT-12.
          </DialogDescription>
        </DialogHeader>
        <Form
          onSubmit={() => void form.handleSubmit()}
          className="flex flex-col gap-5"
        >
          <FieldGroup className="gap-4">
            <form.AppForm>
              <form.FormError />
            </form.AppForm>
            <form.AppField
              name="name"
              listeners={{
                onChange: ({ value }) => {
                  if (!form.getFieldMeta("key")?.isTouched) {
                    form.setFieldValue("key", areaKeyFromName(value), {
                      dontUpdateMeta: true,
                    })
                  }
                },
              }}
            >
              {(field) => <field.TextInput label="Name" required autoFocus />}
            </form.AppField>
            <form.AppField name="key">
              {(field) => (
                <field.TextInput
                  label="Key"
                  required
                  autoCapitalize="characters"
                />
              )}
            </form.AppField>
            <form.AppField name="color">
              {(field) => (
                <Field>
                  <FieldLabel>Colour</FieldLabel>
                  <ColorPicker
                    value={field.state.value}
                    onChange={field.handleChange}
                  />
                </Field>
              )}
            </form.AppField>
            <form.AppForm>
              <form.SubmitButton label="Create area" loadingLabel="Creating…" />
            </form.AppForm>
          </FieldGroup>
        </Form>
      </DialogContent>
    </Dialog>
  )
}

export { NewAreaDialog }
