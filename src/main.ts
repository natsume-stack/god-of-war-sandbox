import './style.css';
import { Game } from './core/Game';
import { GameMode } from './core/Game';
import { Difficulty } from './systems/AI';
import { DEF_BY_ID } from './units/types';

const app = document.getElementById('app')!;

// 容器：渲染画布挂载点
const stage = document.createElement('div');
stage.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
app.appendChild(stage);

const params = new URLSearchParams(location.search);
const mode = (params.get('mode') as GameMode) || 'pve';
const difficulty = (params.get('difficulty') as Difficulty) || 'veteran';
const seed = parseInt(params.get('seed') || '1337', 10) || 1337;

const game = new Game({ container: stage, mode, difficulty, seed });

// PVP：用房间分配的队伍初始化同步层
const myTeam = (params.get('team') === 'red' ? 'red' : 'blue') as 'blue' | 'red';
if (mode === 'pvp') game.setupPvp(myTeam);
game.start();

// 首帧渲染完成后淡出加载提示
requestAnimationFrame(() => requestAnimationFrame(() => {
  const boot = document.getElementById('boot');
  if (boot) {
    boot.classList.add('done');
    setTimeout(() => boot.remove(), 400);
  }
}));

// 调试/自动化接口
(window as any).__game = game;
(window as any).__defs = DEF_BY_ID;
