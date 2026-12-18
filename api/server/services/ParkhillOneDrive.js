/**
 * Parkhill fork (CUSTOMIZATIONS.md §15): wiring for the `onedrive_import` and
 * `onedrive_save` tools. The behavior lives in `packages/api/src/parkhill/onedrive`;
 * this file only hands it the app's file storage and database methods.
 * The file services are required lazily because they sit on the tool loading chain.
 */
const { FileContext } = require('librechat-data-provider');
const { createOneDriveTool, getOneDriveConfig } = require('@librechat/api');
const { findToken, getFiles, getMessages } = require('~/models');

/**
 * @param {'onedrive_import' | 'onedrive_save'} name
 * @param {{ req: ServerRequest }} params
 */
function createParkhillOneDriveTool(name, { req }) {
  const { uploadImageBuffer } = require('~/server/services/Files/process');
  const { getStrategyFunctions } = require('~/server/services/Files/strategies');
  return createOneDriveTool(name, {
    userId: req.user.id,
    conversationId: req.body?.conversationId,
    config: getOneDriveConfig(),
    fetch,
    findToken,
    getFiles,
    getMessages,
    storeFile: (metadata) =>
      uploadImageBuffer({ req, context: FileContext.message_attachment, metadata, resize: false }),
    getDownloadStream: (source, path) => getStrategyFunctions(source).getDownloadStream(req, path),
  });
}

module.exports = { createParkhillOneDriveTool };
