# Independent results for jobs with the same name

The CI workflow and the ship gate both ran a job called test on the same commit of PR #6473. The second success obscured the first failure. The operator needs one answer that keeps every independent failure visible while allowing a later rerun of that job to recover.

Assume a single pull request head per read, GitHub workflow names where available, and no extra API calls. Group by source with the data already returned. Keep the approval rules and check names stable. Reject a global newest result because independent jobs collide. Reject keeping all failures forever because retries must recover. Prove the distinction with the observed ordering and its reverse.
