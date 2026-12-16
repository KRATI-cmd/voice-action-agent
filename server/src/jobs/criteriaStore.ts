import fs from "node:fs";
import path from "node:path";
import { log } from "../logger.js";
import { criteriaSchema, EMPTY_CRITERIA, type JobCriteria, type JobCriteriaPatch } from "./types.js";

/** The saved search criteria (one set per server; this is a personal tool). Mirrored to a JSON file. */
export class CriteriaStore {
  private criteria: JobCriteria = { ...EMPTY_CRITERIA };

  constructor(private readonly file?: string) {
    if (file) this.load();
  }

  get(): JobCriteria {
    return { ...this.criteria };
  }

  /** Merges a patch: fields not mentioned keep their value; null clears experience / salary. */
  update(patch: JobCriteriaPatch): JobCriteria {
    this.criteria = criteriaSchema.parse({ ...this.criteria, ...patch });
    this.persist();
    return this.get();
  }

  clear(): JobCriteria {
    this.criteria = { ...EMPTY_CRITERIA };
    this.persist();
    return this.get();
  }

  private load() {
    try {
      this.criteria = criteriaSchema.parse(JSON.parse(fs.readFileSync(this.file!, "utf8")));
    } catch (error: any) {
      if (error?.code !== "ENOENT") log.warn("criteria_load_failed", { error });
    }
  }

  private persist() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.criteria, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (error) {
      log.warn("criteria_persist_failed", { error });
    }
  }
}

// Set JOB_CRITERIA_PATH="" to keep criteria in memory only (tests do this).
const configured = process.env.JOB_CRITERIA_PATH;
const file = configured === undefined ? "./data/job-criteria.json" : configured;
export const criteriaStore = new CriteriaStore(file ? path.resolve(process.cwd(), file) : undefined);
