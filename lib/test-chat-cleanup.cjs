const controlOwner = require('./control-owner.cjs');
const controlClient = require('./control-client.cjs');
const {verifyDeletion, inspectTest} = require('./test-ownership.cjs');
const {readTestTranscript, verifyTestTranscript} = require('./goal-test.cjs');

async function deleteOwnedTest(app, home, {test, creation, expected}, {
 timeoutMs,
 find = controlOwner.findControlOwner,
 connect = controlClient.connectControl,
 inspect = id => inspectTest(id, home),
 readTranscript = id => readTestTranscript(id, home)
}) {
 const {threadId, turnId, transcriptHash, proofHash, requireNoGoal, requireNoRelatedChats, ...context} = expected;
 if (threadId !== test.threadId || !turnId || !transcriptHash || !proofHash || requireNoGoal !== true || requireNoRelatedChats !== true) {
  throw new Error('test_delete_request_invalid');
 }
 let client, result, failure;
 try {
  const owner = await find({home, timeoutMs});
  client = await connect({...owner, timeoutMs});
  const reply = await client.request('thread/delete', {threadId}, {
   beforeSend: async () => {
    const currentOwner = await find({home, timeoutMs});
    if (['serverPid', 'gatewayPid', 'nonce', 'socketPath', 'executable'].some(key => currentOwner[key] !== owner[key])) {
     throw new Error('control_owner_changed');
    }
    const denied = await verifyDeletion(app, test, creation, context, {turnId, transcriptHash}, {
     readTranscript, verifyTranscript: verifyTestTranscript, inspect
    });
    if (denied) throw new Error(denied);
   }
  });
  if (!reply || typeof reply !== 'object' || Array.isArray(reply) || inspect(threadId).exists !== false) {
   throw new Error('test_delete_unconfirmed');
  }
  result = {threadId, deleted: true};
 } catch (error) {
  failure = error;
 }
 try {
  await client?.close();
 } catch (error) {
  if (failure) failure.cleanupReason = error.message;
  else result.cleanupError = error.message;
 }
 if (failure) throw failure;
 return result;
}
module.exports = {deleteOwnedTest};
