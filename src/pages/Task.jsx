// Task board page: dynamic route /task/:task_stage. Same UI for every task stage,
// so new task stages (added to the case_stage enum) work with no new files.
// Access is enforced by can_see_case() RLS — only roles allowed for this task stage see the case.
import { useParams } from 'react-router-dom';
import TaskBoard from '../components/TaskBoard';

export default function TaskPage() {
  const { task } = useParams();
  return <TaskBoard task={task} />;
}
