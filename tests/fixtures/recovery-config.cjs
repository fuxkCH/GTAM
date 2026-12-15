// Recovery scenarios opt in explicitly; distribution defaults keep event listeners off.
const {defaults}=require('../../lib/recovery.cjs');
module.exports={defaults:{...defaults,stopHookEnabled:true,postModelRequestHookEnabled:true,triggerPatterns:['TEST_CONTEXT_LIMIT']}};
