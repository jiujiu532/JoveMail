import { createContext } from 'react';

// 只标记已由中心页头提供主标题的子树，独立页面保留原有标题。
export const ConsoleHubContext = createContext(false);
