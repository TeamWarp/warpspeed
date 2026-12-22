// 1. Create a GH client and make the API calls we need
    // We probably need to be mindful of rate limits. We can find out what key they limit against and build some distributed lock that all D.O.s share?
// 2. Transform GH client data
// 3. Reconcile decision to either stop and deal with side effects (revoking approvals, updating checks, comments, etc) or review
// 4. If should spin up review, launch workflow