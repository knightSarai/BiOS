import { BadRequestError, ConflictError } from "@knight-os/core/errors"

export class AreaKeyTakenError extends ConflictError {
  constructor(key: string) {
    super(`${key} is already used.`)
  }
}

export class IdTakenError extends ConflictError {
  constructor(id: string) {
    super(`${id} is already used.`)
  }
}

export class TypeHasSubtypesError extends ConflictError {
  constructor(typeName: string) {
    super(`Move or delete the subtypes of ${typeName} first.`)
  }
}

export class FieldNameTakenError extends ConflictError {
  constructor(takenName: string) {
    super(`There is already a field called ${takenName}.`)
  }
}

export class FileUsedElsewhereError extends ConflictError {
  constructor() {
    super("This file is used elsewhere; detach it instead.")
  }
}

export class FolderLoopError extends BadRequestError {
  constructor() {
    super("A folder can't go inside itself.")
  }
}

export class SystemFolderMoveError extends BadRequestError {
  constructor() {
    super("This folder can't be moved.")
  }
}

export class SystemFolderChangeError extends BadRequestError {
  constructor(action: "renamed" | "deleted") {
    super(`This folder can't be ${action}.`)
  }
}
