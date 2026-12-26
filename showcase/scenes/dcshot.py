from record import Timeline
SCENE = Timeline(3000, start=(1700, 560), setup="__stage.mock.stage([])")
SCENE.at(500).js("__stage.notify({id:'d1',app:'Discord',title:'maya',body:'are we still on for tonight?',avatar:'/showcase/assets/gen/av_sunset.png',avatarRound:true})")
