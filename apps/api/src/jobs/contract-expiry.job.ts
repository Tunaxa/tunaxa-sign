import { contractExpiryQueue, createWorker, type ContractExpiryJob } from "@axa-sign/queue";
import { CONTRACT_EXPIRY_JOB_INTERVAL_MS } from "@axa-sign/shared";
import { ContractService } from "../modules/contracts/contract.service";

export async function startContractExpiryJob() {
  const contractService = new ContractService();

  const worker = createWorker<ContractExpiryJob>(
    "contract-expiry",
    async () => {
      return contractService.expireDueContracts();
    },
    { concurrency: 1 }
  );

  await contractExpiryQueue.add(
    "expire-due-contracts",
    { triggeredAt: new Date().toISOString() },
    {
      repeat: { every: CONTRACT_EXPIRY_JOB_INTERVAL_MS },
      jobId: "expire-due-contracts",
    }
  );

  return worker;
}
