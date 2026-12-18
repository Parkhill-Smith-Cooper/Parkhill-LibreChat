import type { ExtendedJsonSchema } from '~/tools/registry/schema';

export const ONEDRIVE_IMPORT_TOOL = 'onedrive_import' as const;
export const ONEDRIVE_SAVE_TOOL = 'onedrive_save' as const;
export const ONEDRIVE_TOOL_NAMES: readonly ['onedrive_import', 'onedrive_save'] = [
  ONEDRIVE_IMPORT_TOOL,
  ONEDRIVE_SAVE_TOOL,
];
export type OneDriveToolName = (typeof ONEDRIVE_TOOL_NAMES)[number];

/** Artifact key the tool-end callback reads to attach an imported file to the reply. */
export const ONEDRIVE_ARTIFACT_KEY = 'parkhill_onedrive_file' as const;

/** An imported file's record; the reply attachment carries all of its fields. */
export interface OneDriveImportedFile {
  file_id: string;
  filename: string;
}

export type ImportArtifact = { [ONEDRIVE_ARTIFACT_KEY]: OneDriveImportedFile } | undefined;

const driveIdProperty = {
  type: 'string',
  description:
    "The OneDrive drive id from the Microsoft 365 tools (for example a list-folder-files or search-onedrive-files result's parentReference.driveId). Omit for the user's own OneDrive.",
} as const;

export const oneDriveImportSchema: ExtendedJsonSchema = {
  type: 'object',
  properties: {
    item_id: {
      type: 'string',
      minLength: 1,
      description:
        'The id of the OneDrive file, from a Microsoft 365 list-folder-files, search-onedrive-files or get-drive-item result.',
    },
    drive_id: driveIdProperty,
  },
  required: ['item_id'],
};

export const oneDriveSaveSchema: ExtendedJsonSchema = {
  type: 'object',
  properties: {
    file_id: {
      type: 'string',
      description:
        'The chat file to save: a generated_image_id from an image tool, an image id from the conversation, or a file_id returned by onedrive_import. Give this or filename.',
    },
    filename: {
      type: 'string',
      description:
        'The name of a file already in this conversation (an upload, a generated image or a Run Code output), used when its id is unknown.',
    },
    folder_id: {
      type: 'string',
      minLength: 1,
      description:
        'The id of the destination OneDrive folder, from the Microsoft 365 tools. Use "root" for the top of the drive.',
    },
    drive_id: driveIdProperty,
    name: {
      type: 'string',
      description:
        'The file name to use in OneDrive, with its extension. Defaults to the chat file name. An existing file is never replaced: OneDrive adds a number to the new name instead.',
    },
  },
  required: ['folder_id'],
};

const IMPORT_DESCRIPTION = `Copies a file from the user's OneDrive or SharePoint into this chat as a regular chat file, without passing its contents through the conversation. Use it instead of the Microsoft 365 download-bytes tool for images, renders, PDFs and any file over a few KB.

Find the file first with the Microsoft 365 tools (list-folder-files, search-onedrive-files), then pass its id and drive id here. The result gives the new file_id. For an image, pass that file_id in image_ids to an image tool to edit or reference it.`;

const SAVE_DESCRIPTION = `Saves a file from this chat (a generated image, an upload, a Run Code output or an imported file) to a folder in the user's OneDrive or SharePoint, without passing its contents through the conversation. Use it instead of the Microsoft 365 upload-file-content tool.

Find the destination folder id with the Microsoft 365 tools first. An existing file is never replaced; OneDrive renames the new one. Tell the user the saved file's name and link.`;

export const ONEDRIVE_TOOL_DEFINITIONS: Record<
  OneDriveToolName,
  {
    name: OneDriveToolName;
    description: string;
    schema: ExtendedJsonSchema;
    responseFormat: 'content_and_artifact' | 'content';
  }
> = {
  [ONEDRIVE_IMPORT_TOOL]: {
    name: ONEDRIVE_IMPORT_TOOL,
    description: IMPORT_DESCRIPTION,
    schema: oneDriveImportSchema,
    responseFormat: 'content_and_artifact',
  },
  [ONEDRIVE_SAVE_TOOL]: {
    name: ONEDRIVE_SAVE_TOOL,
    description: SAVE_DESCRIPTION,
    schema: oneDriveSaveSchema,
    responseFormat: 'content',
  },
};

export function isOneDriveToolName(name: string): name is OneDriveToolName {
  return (ONEDRIVE_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * The attachment for an `onedrive_import` result, shaped like the image-tool path in
 * the tool-end callback so the reply shows the file and later turns can use it.
 */
export function getOneDriveAttachment(
  output: { artifact?: unknown; tool_call_id?: string },
  metadata: { run_id?: string; thread_id?: string } | undefined,
):
  | (OneDriveImportedFile & { messageId?: string; toolCallId?: string; conversationId?: string })
  | null {
  const artifact = output.artifact as ImportArtifact | null;
  const file = artifact?.[ONEDRIVE_ARTIFACT_KEY];
  if (!file || typeof file.file_id !== 'string') {
    return null;
  }
  return {
    ...file,
    messageId: metadata?.run_id,
    toolCallId: output.tool_call_id,
    conversationId: metadata?.thread_id,
  };
}

export interface OneDriveCatalogTool {
  type: 'function';
  function: { name: OneDriveToolName; description: string; parameters: ExtendedJsonSchema };
}

/**
 * The startup tool catalog entries. The Tool Library lists a manifest tool only when the
 * catalog has it, so without these the tools load at run time but cannot be added to an agent.
 * Honors `includedTools` / `filteredTools` like the other built-in tools.
 */
export function getOneDriveCatalogTools(
  included: string[],
  filtered: string[],
): OneDriveCatalogTool[] {
  return ONEDRIVE_TOOL_NAMES.filter((name) =>
    included.length > 0 ? included.includes(name) : !filtered.includes(name),
  ).map((name) => ({
    type: 'function',
    function: {
      name,
      description: ONEDRIVE_TOOL_DEFINITIONS[name].description,
      parameters: ONEDRIVE_TOOL_DEFINITIONS[name].schema,
    },
  }));
}
