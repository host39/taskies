import type { Task } from "@taskies/wasm";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { addTask, toggleTask } from "@web/tasks/list";
import { type FormEvent, useState } from "react";

const HomePage = () => {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    try {
      setTasks(addTask(tasks, title, crypto.randomUUID(), Date.now()));
      setTitle("");
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  return (
    <div className="mx-auto max-w-xl p-8">
      <PageTitle page="Inbox" />
      <h1 className="text-2xl font-bold">Inbox</h1>
      <form onSubmit={submit} className="mt-6 flex gap-2">
        <input
          aria-label="Task name"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Add a task"
          className="flex-1 rounded-md border border-gray-300 bg-white px-3 py-2"
        />
        <button type="submit" className="rounded-md bg-red-600 px-4 py-2 font-medium text-white">
          Add
        </button>
      </form>
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-700">
          {error}
        </p>
      )}
      <ul className="mt-6 divide-y divide-gray-200">
        {tasks.map((task) => (
          <li key={task.id} className="flex items-center gap-3 py-2">
            <input
              type="checkbox"
              aria-label={`Complete ${task.title}`}
              checked={task.completedAt !== null}
              onChange={() => setTasks(toggleTask(tasks, task.id, Date.now()))}
            />
            <span className={task.completedAt === null ? "" : "text-gray-400 line-through"}>
              {task.title}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
};

export default HomePage;
