import {
  Heading1,
  Heading2,
  Heading3,
  Image,
  List,
  ListChecks,
  ListCollapse,
  ListOrdered,
  Minus,
  Paperclip,
  Shapes,
  TextQuote,
  Type,
  Workflow,
  type LucideIcon,
} from "lucide-react"
import type { BlockKind } from "../block-catalog"

const blockIcons: Record<BlockKind, LucideIcon> = {
  paragraph: Type,
  heading1: Heading1,
  heading2: Heading2,
  heading3: Heading3,
  bullet_list: List,
  ordered_list: ListOrdered,
  task_list: ListChecks,
  blockquote: TextQuote,
  mermaid: Workflow,
  collapsible: ListCollapse,
  horizontal_rule: Minus,
  drawing: Shapes,
  image: Image,
  file: Paperclip,
}

export { blockIcons }
